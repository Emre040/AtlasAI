'use strict';

const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');

const { loadRuntimeConfig } = require('./src/config/runtime');
const { log } = require('./src/logging/logger');
const { migrationStatus } = require('./src/database/migrations');
const { createDatabaseClient } = require('./src/database/client');
const { BatchRepository } = require('./src/database/repositories/batches');
const { ConversationRepository } = require('./src/database/repositories/conversations');
const { EvaluationFeedbackRepository } = require('./src/database/repositories/evaluationFeedback');
const { RequestEventRepository } = require('./src/database/repositories/requestEvents');
const { RunRepository } = require('./src/database/repositories/runs');
const { WorkspaceRepository } = require('./src/database/repositories/workspaces');
const { localData } = require('./src/hpa/localData');
const { duckStore } = require('./src/hpa/duckStore');
const { initializeInferenceGateway, resolveActiveModel } = require('./src/inference/gateway');
const { initializePlatformConfig } = require('./src/policy/config');
const { PolicyEngine } = require('./src/policy/limits');
const { createPolicyMiddleware } = require('./src/policy/middleware');
const { loadSessionConfig } = require('./src/security/config');
const { VisitorProviderKeyRepository, encryptionKeyFromHex } = require('./src/security/providerKeys');
const { SessionService } = require('./src/security/sessionService');
const { configureWorkspaceRoot } = require('./src/system/aso/workspaceStore');
const { DeploymentService } = require('./src/system/deployment/service');
const { createAuthenticationMiddleware } = require('./src/http/middleware/authenticate');
const { createCorsOptions } = require('./src/http/middleware/cors');
const { errorHandler } = require('./src/http/middleware/errorHandler');
const { createGlobalRateLimit } = require('./src/http/middleware/globalRateLimit');
const { createRequestEventMiddleware } = require('./src/http/middleware/requestEvents');
const { createRouter: createAuthRouter } = require('./src/http/routes/auth');
const { createRouter: createBatchRouter } = require('./src/http/routes/batch');
const { createRouter: createConversationsRouter } = require('./src/http/routes/conversations');
const { createRouter: createDeployRouter } = require('./src/http/routes/deploy');
const { createRouter: createEvaluationRouter } = require('./src/http/routes/evaluation');
const { createRouter: createEvaluationExportRouter } = require('./src/http/routes/evaluationExport');
const { createRouter: createHpaProxyRouter } = require('./src/http/routes/hpaProxy');
const { createRouter: createModelsRouter } = require('./src/http/routes/models');
const { createRouter: createProviderKeysRouter } = require('./src/http/routes/providerKeys');
const { createRouter: createQueryRouter } = require('./src/http/routes/query');
const { createRouter: createWorkspaceRouter } = require('./src/http/routes/workspaces');

// Whether the database has every migration this code expects (read only). The server still
// starts when one is missing, so a forgotten `npm run migrate` does not take the service down,
// but it says so loudly at start and in /healthz; the features of the missing migration fail
// until it is applied.
async function checkSchema(db) {
  const connection = await db.pool.getConnection();
  try {
    const { plan } = await migrationStatus(connection);
    const pending = plan.steps
      .filter(step => step.migration)
      .map(step => step.migration.file);
    const result = { upToDate: !pending.length && !plan.problems.length, pending, problems: plan.problems };
    if (plan.problems.length) {
      log.error('SCHEMA_MIGRATIONS_PROBLEM', 'The database schema does not match the migrations; run `node scripts/migrate.js status`', result);
    } else if (pending.length) {
      log.warn('SCHEMA_MIGRATIONS_PENDING', 'Migrations are pending; run `npm run migrate` (`npm run migrate:status` to see them first)', result);
    } else {
      log.info('SCHEMA_UP_TO_DATE', 'The database has every migration');
    }
    return result;
  } catch (error) {
    log.error('SCHEMA_CHECK_FAILED', 'Could not read the migration state', { error });
    return { upToDate: false, pending: [], problems: [`schema check failed: ${error.message}`] };
  } finally {
    connection.release();
  }
}

async function bootstrap() {
  const runtime = loadRuntimeConfig(__dirname);
  const sessionConfig = loadSessionConfig();
  const db = await createDatabaseClient();
  const schemaState = await checkSchema(db);
  const gateway = await initializeInferenceGateway(db);
  const platformConfig = await initializePlatformConfig(db);
  configureWorkspaceRoot(runtime.workspaceRoot);
  localData.configure({ root: runtime.dataLocalRoot, db });
  // The release database beside the files: built or brought up to date before the server answers.
  const activeHpaVersion = platformConfig.current().activeHpaVersion;
  await duckStore.ensure({ root: runtime.dataLocalRoot, version: activeHpaVersion, datasets: await localData.datasets.listReady(activeHpaVersion), log: message => log.info('HPA_DUCKDB', message) });

  const batches = new BatchRepository(db);
  const conversations = new ConversationRepository(db);
  const evaluationFeedback = new EvaluationFeedbackRepository(db);
  const requestEvents = new RequestEventRepository(db);
  const runs = new RunRepository(db);
  const workspaces = new WorkspaceRepository(db);
  const providerKeys = new VisitorProviderKeyRepository(db, encryptionKeyFromHex(runtime.providerKeySecret));
  const policyEngine = new PolicyEngine(db, platformConfig);
  const sessionService = new SessionService(db, sessionConfig);
  const deploymentService = new DeploymentService({
    ...runtime.deployment,
    scriptPath: path.join(__dirname, 'deploy', 'production', 'deploy.sh')
  });
  const {
    optionalAuthentication,
    requireAuthentication,
    requireCsrf
  } = createAuthenticationMiddleware(sessionService, sessionConfig);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', runtime.trustProxy);
  app.use(helmet());
  app.use(createRequestEventMiddleware(requestEvents, runtime.cloudflare));
  app.use(cors(createCorsOptions(runtime.corsOrigins)));
  app.use(createGlobalRateLimit(runtime.globalRateLimit));

  app.get('/healthz', async (req, res, next) => {
    try {
      const model = await resolveActiveModel();
      res.json({
        ok: true,
        app: runtime.appName,
        database: db.mode,
        inferenceModel: model.configKey,
        inferenceProvider: model.providerKey,
        schemaUpToDate: schemaState.upToDate,
        pendingMigrations: schemaState.pending
      });
    } catch (error) {
      next(error);
    }
  });

  app.use(express.json({ limit: runtime.jsonLimit, strict: true }));
  app.use('/deploy', createDeployRouter({ deploymentService }));
  // The research team's export carries its own bearer token, which visitor authentication would
  // refuse as a session token, so it is mounted before optionalAuthentication and /evaluation.
  app.use('/evaluation/export', createEvaluationExportRouter({ evaluationFeedback, secret: runtime.evaluationExportToken, workspaceRoot: runtime.workspaceRoot }));
  app.use(optionalAuthentication);

  app.use('/auth', createAuthRouter({
    sessionService,
    requireAuthentication,
    requireCsrf,
    config: sessionConfig
  }));
  const admitQuery = createPolicyMiddleware({
    gateway, platformConfig, policyEngine, providerKeys, requestEvents, routeKind: 'query'
  });
  const admitBatch = createPolicyMiddleware({
    gateway,
    platformConfig,
    policyEngine,
    providerKeys,
    requestEvents,
    routeKind: 'batch',
    batchQueryCount: req => (Array.isArray(req.body?.queries) ? req.body.queries.length : 0)
  });
  app.use('/conversations', requireAuthentication, requireCsrf, createConversationsRouter({ conversations, runs }));
  app.use('/evaluation', requireAuthentication, requireCsrf, createEvaluationRouter({ evaluationFeedback }));
  app.use('/models', requireAuthentication, requireCsrf, createModelsRouter({ gateway, platformConfig, providerKeys }));
  app.use('/keys', requireAuthentication, requireCsrf, createProviderKeysRouter({ providerKeys, platformConfig }));
  app.use('/query', requireAuthentication, requireCsrf, admitQuery, createQueryRouter({ db, conversations, runs }));
  // Only submissions are admitted by policy; status polls never touch a model.
  const admitBatchSubmission = (req, res, next) => (
    req.method === 'POST' && req.path === '/' ? admitBatch(req, res, next) : next()
  );
  app.use('/batch', requireAuthentication, requireCsrf, admitBatchSubmission, createBatchRouter({
    db,
    batches,
    batchSecret: runtime.batchSecret
  }));
  app.use('/workspaces', requireAuthentication, requireCsrf, createWorkspaceRouter({ workspaces }));
  app.use('/hpa-proxy', requireAuthentication, requireCsrf, createHpaProxyRouter());

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));
  app.use(errorHandler);

  const server = app.listen(runtime.port, runtime.host, () => {
    log.info('SERVER_LISTENING', `${runtime.appName} listening`, { host: runtime.host, port: runtime.port });
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('SERVER_SHUTDOWN', 'Shutting down', { signal });
    platformConfig.stopRefreshing();
    server.close(async error => {
      try {
        await db.end();
      } finally {
        process.exit(error ? 1 : 0);
      }
    });
  }
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  return { app, server, db };
}

// A promise nobody handled is logged with its stack and the server keeps serving; an exception
// nothing caught leaves the process in an unknown state, so it is logged and the process exits
// (PM2 or podman starts it again).
function installProcessHandlers() {
  process.on('unhandledRejection', reason => {
    log.error('UNHANDLED_REJECTION', 'A promise failed and nothing handled it', { error: reason });
  });
  process.on('uncaughtException', error => {
    log.fatal('UNCAUGHT_EXCEPTION', 'An exception reached the top; the process exits', { error });
    process.exit(1);
  });
}

if (require.main === module) {
  installProcessHandlers();
  bootstrap().catch(error => {
    log.fatal('STARTUP_FAILED', 'AtlasAI failed to start', { error });
    process.exit(1);
  });
}

module.exports = { bootstrap, checkSchema };
