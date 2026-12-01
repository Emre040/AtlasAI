'use strict';

const mysql = require('mysql2/promise');
const { log } = require('../logging/logger');

const REQUIRED_DATABASE_ENV = [
  'HPA_DB_HOST',
  'HPA_DB_USER',
  'HPA_DB_PASS',
  'HPA_DB_NAME',
  'HPA_DB_CONN'
];
const MAX_TRANSACTION_ATTEMPTS = 3;
// Errors after which InnoDB has rolled the work back and running it again is safe.
const RETRYABLE_TRANSACTION_ERRORS = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

// 20-60 ms before the second attempt, 40-120 ms before the third: random, so two transactions
// that deadlocked each other do not meet again at the same moment.
function retryPauseMs(attempt, random = Math.random) {
  const base = 20 * attempt;
  return Math.round(base + random() * base * 2);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requireDatabaseConfig() {
  const missing = REQUIRED_DATABASE_ENV.filter(key => !process.env[key]);
  if (missing.length) {
    throw new Error(`Missing required database configuration: ${missing.join(', ')}`);
  }

  const connectionLimit = Number.parseInt(process.env.HPA_DB_CONN, 10);
  if (!Number.isInteger(connectionLimit) || connectionLimit < 1) {
    throw new Error('HPA_DB_CONN must be a positive integer.');
  }

  return {
    host: process.env.HPA_DB_HOST,
    user: process.env.HPA_DB_USER,
    password: process.env.HPA_DB_PASS,
    database: process.env.HPA_DB_NAME,
    connectionLimit
  };
}

class QueryClient {
  constructor(connection) {
    this.connection = connection;
  }

  query(sql, params) {
    return this.connection.query(sql, params);
  }

  execute(sql, params) {
    return this.connection.execute(sql, params);
  }
}

class DatabaseClient extends QueryClient {
  constructor(pool) {
    super(pool);
    this.pool = pool;
    this.mode = 'mysql';
  }

  // Runs `work` in one transaction. A deadlock or a lock wait timeout rolls the whole transaction
  // back and runs it again after a short random pause (the other transaction usually finishes in
  // the meantime), at most MAX_TRANSACTION_ATTEMPTS times. A connection that died during the work
  // (a fatal error, or a rollback that cannot be sent) is destroyed instead of being handed back
  // to the pool, so the next request does not get a closed connection ("Can't add new command when
  // connection is in closed state"), and the error the caller sees is the one that broke it.
  async transaction(work) {
    if (typeof work !== 'function') throw new TypeError('transaction requires a callback.');

    const connection = await this.pool.getConnection();
    let broken = false;
    try {
      for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
        try {
          await connection.beginTransaction();
          const result = await work(new QueryClient(connection));
          await connection.commit();
          return result;
        } catch (error) {
          if (error?.fatal) broken = true;
          if (!broken) {
            try {
              await connection.rollback();
            } catch (rollbackError) {
              broken = true;
              log.warn('DB_ROLLBACK_FAILED', 'Rollback after a failed transaction could not be sent; the connection is dropped', {
                error: rollbackError,
                cause: { code: error?.code, sqlMessage: error?.sqlMessage }
              });
            }
          }
          if (broken || !RETRYABLE_TRANSACTION_ERRORS.has(error?.code) || attempt === MAX_TRANSACTION_ATTEMPTS) {
            throw error;
          }
          const pauseMs = retryPauseMs(attempt);
          log.warn('DB_TRANSACTION_RETRY', 'Transaction is retried', {
            code: error.code,
            attempt,
            maxAttempts: MAX_TRANSACTION_ATTEMPTS,
            pauseMs
          });
          await sleep(pauseMs);
        }
      }
      throw new Error('Transaction retry invariant failed.');
    } finally {
      if (broken) connection.destroy();
      else connection.release();
    }
  }

  end() {
    return this.pool.end();
  }
}

async function createDatabaseClient() {
  const config = requireDatabaseConfig();
  const pool = mysql.createPool({
    host: config.host,
    user: config.user,
    password: config.password,
    database: config.database,
    waitForConnections: true,
    connectionLimit: config.connectionLimit,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    timezone: 'Z',
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: true
  });

  try {
    await pool.query('SELECT 1');
  } catch (error) {
    await pool.end();
    const suffix = error?.code ? ` (${error.code})` : '';
    throw new Error(`MySQL connection failed${suffix}.`, { cause: error });
  }

  log.info('DB_CONNECTED', 'Connected to MySQL', { host: config.host, database: config.database, connectionLimit: config.connectionLimit });
  return new DatabaseClient(pool);
}

module.exports = { createDatabaseClient, DatabaseClient, RETRYABLE_TRANSACTION_ERRORS, requireDatabaseConfig, retryPauseMs };
