#!/usr/bin/env node
'use strict';

// The script that submits the questions of the ambiguity evaluation through the
// conversation route (Backend/src/http/routes/query.js) against read-only MySQL
// and local HPA 25.1 DuckDB. Only the machine paths and the names of the two
// record files changed; all model, agent, and routing logic is unchanged.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const EFFORT = 'low';
const MAX_TURNS = 40;

let EVAL_DIR = path.resolve(__dirname, '..');
let INPUTS_DIR = path.join(EVAL_DIR, 'inputs');
let LEDGER_PATH = path.join(EVAL_DIR, 'run_ledger.jsonl');
let DATA_LOCAL = path.join(REPO_ROOT, 'Backend/data_local');

function md5(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function appendLedger(entry) {
  fs.appendFileSync(LEDGER_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
}

function extractRoutePrompts(qjsPath, orchestrator, ANSWERED_PREFIX) {
  const qjs = fs.readFileSync(qjsPath, 'utf8');
  const mConst = qjs.match(/const CLARIFY_RULE = `([\s\S]*?)`;/);
  const m1 = qjs.match(/let systemContent = `([\s\S]*?)`;/);
  const m2 = qjs.match(/content: `(Choose the right tool\.[\s\S]*?)`/);
  if (!mConst || !m1 || !m2) {
    throw new Error(`Could not extract CLARIFY_RULE / sys1 / sys2 from ${qjsPath}`);
  }
  const clarifyRule = mConst[1].replace('${ANSWERED_PREFIX}', ANSWERED_PREFIX);
  const sys1 = m1[1]
    .replace('${orchestrator.OUT_OF_SCOPE_REPLY}', orchestrator.OUT_OF_SCOPE_REPLY)
    .replace('${CLARIFY_RULE}', clarifyRule);
  const sys2 = m2[1].replace('${CLARIFY_RULE}', clarifyRule);
  return { sys1, sys2 };
}

function isQuestionnaireAnswer(messages, ANSWERED_PREFIX) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      return typeof messages[i].content === 'string' && messages[i].content.trimStart().startsWith(ANSWERED_PREFIX);
    }
  }
  return false;
}

function synthesisStyle(toolName) {
  if (toolName === 'clarify_hpa') {
    return (
      'The request was ambiguous and the questions that settle it are displayed as cards under your text; the user picks an option or types an answer for each. ' +
      'In one or two sentences say what is unclear and ask the user to answer the questions below. ' +
      'Do not list the questions or the options yourself, and do not answer the request.'
    );
  }
  if (toolName === 'dictionary_expert_hpa') {
    return (
      'The tool retrieved educational content from the HPA Dictionary. ' +
      "Your job is to ANSWER THE USER'S ORIGINAL QUESTION using this content as your source. " +
      'Do NOT just summarize the page - directly address what they asked. ' +
      'Mention that tissue images are displayed below for visual reference. ' +
      'Keep your answer focused and relevant to their question.'
    );
  }
  if (toolName === 'investigator_hpa') {
    return (
      'The tool has returned comprehensive information about the gene. ' +
      'Present the answer field from the result DIRECTLY and COMPLETELY to the user. ' +
      'Do NOT summarize or paraphrase - output the full detailed answer as-is. ' +
      "You may add a brief intro like 'Here's what I found about [gene]:' but then present ALL the data. " +
      'The user wants to see all the specific values, numbers, and details.'
    );
  }
  if (toolName === 'aso_hpa') {
    return (
      'A study just completed: a planned graph of operations over the Human Protein Atlas whose full report, ' +
      'figures and graph are displayed above your text. Give the reader the answer in 3-6 sentences: the main ' +
      'finding, the strongest candidates or numbers with their node ids in brackets as the report cites them ' +
      '(for example [n16]), and any limitation the report states (steps that failed, requirements the database ' +
      'could not express). Use only what the report says. Do not repeat the report or list every gene.'
    );
  }
  return (
    'Provide a brief confirmation of the search results. State the count of results. ' +
    "Example: 'I found 267 liver-enriched genes! The results are displayed below.' " +
    'Keep it to 1-3 short sentences. ' +
    "IMPORTANT: If the tool output mentions 'Limitations' or filters that couldn't be matched, " +
    "you MUST briefly tell the user what was approximated (e.g., 'Note: HPA doesn't have a specific filter for X, so I used Y instead.'). " +
    'Do NOT list gene names. No links needed. ' +
    'If zero results, explain that the specific filter combination returned no matches and suggest adjusting the query.'
  );
}

async function synthesizeAnswer({ gateway, inference, getActiveModel, model, base, toolCall, toolName, toolResult }) {
  if (toolName === 'dictionary_expert_hpa' && toolResult?.result?.mode === 'reader') {
    const r = toolResult.result;
    return {
      text: (r.summary_md || 'The atlas pages read did not answer this question.').trim(),
      finish_reason: 'verbatim_reader',
    };
  }
  const styleSystemMessage = synthesisStyle(toolName);
  let finalMessages;
  if (!model.supportsToolRoleMessages) {
    const toolPayload = toolResult?.summary_md || JSON.stringify(toolResult?.result || { status: 'ok' });
    finalMessages = [
      ...base,
      { role: 'system', content: styleSystemMessage },
      { role: 'user', content: `Tool output:\n${toolPayload}` },
    ];
  } else {
    finalMessages = [
      ...base,
      { role: 'assistant', content: null, tool_calls: [toolCall] },
      {
        role: 'tool',
        tool_call_id: toolCall.id || 'call_1',
        content: JSON.stringify({
          status: toolResult?.status || 'ok',
          summary_md: toolResult?.summary_md || null,
          result: toolResult?.result || null,
        }),
      },
      { role: 'system', content: styleSystemMessage },
    ];
  }
  const resp = await gateway.runWithActiveModel(model, () =>
    inference.withContext({ purpose: 'synthesis', reasoningEffort: EFFORT }, () =>
      inference.chat.completions.create({ messages: finalMessages, stream: false })
    )
  );
  const choice = resp?.choices?.[0] || {};
  return {
    text: String(choice?.message?.content || '').trim(),
    finish_reason: choice?.finish_reason || null,
  };
}

async function executeDataTool({ gateway, inference, orchestrator, workspaceStore, db, model, toolName, toolArgs, rawQuery, historyText, wsDir }) {
  const args = { ...(toolArgs || {}) };
  if (toolName === 'deep_research_hpa' || toolName === 'investigator_hpa') {
    args.mode = 'offline';
  }
  if (toolName === 'aso_hpa') {
    args.mode = 'offline';
    args.max_turns = MAX_TURNS;
    args.reasoning_effort = EFFORT;
    await fsp.mkdir(wsDir, { recursive: true, mode: 0o700 });
    workspaceStore.configureWorkspaceRoot(wsDir);
  }
  const steps = [];
  const t0 = Date.now();
  const execRes = await gateway.runWithActiveModel(model, () =>
    inference.withContext({ purpose: 'agent', agentKey: toolName, reasoningEffort: EFFORT }, () =>
      orchestrator.execute(toolName, args, {
        rawQuery,
        history: historyText || null,
        db,
        visitorId: 1,
        reasoningEffort: EFFORT,
        onStep: async (ev) => { steps.push(ev); },
      })
    )
  );
  return { execRes, steps, durationMs: Date.now() - t0 };
}

async function main() {
  const { values } = parseArgs({
    options: {
      phase: { type: 'string' }, // turn1 | turn2
      model: { type: 'string' }, // gemini-3.8-flash | alibaba-qwen3.8-27b
      set: { type: 'string', default: 'all' }, // blind | known | all
      items: { type: 'string', default: 'all' },
      forms: { type: 'string', default: 'both' }, // ambiguous | explicit | both
      backend: { type: 'string', default: path.join(REPO_ROOT, 'Backend') },
      'eval-dir': { type: 'string', default: EVAL_DIR },
      'data-local': { type: 'string', default: DATA_LOCAL },
      env: { type: 'string', default: path.join(REPO_ROOT, 'Backend/.env') },
    },
  });
  if (!['turn1', 'turn2'].includes(values.phase)) throw new Error('--phase must be turn1 or turn2');
  if (!values.model) throw new Error('--model is required');

  EVAL_DIR = path.resolve(values['eval-dir']);
  INPUTS_DIR = path.join(EVAL_DIR, 'inputs');
  LEDGER_PATH = path.join(EVAL_DIR, 'run_ledger.jsonl');
  DATA_LOCAL = path.resolve(values['data-local']);

  const freeze = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, 'freeze.json'), 'utf8'));
  const commitShort = freeze.commits.new_short;
  const CODE_BACKEND = path.resolve(values.backend);

  require(path.join(CODE_BACKEND, 'node_modules/dotenv')).config({
    path: path.resolve(values.env),
    quiet: true,
  });
  const mysql = require(path.join(CODE_BACKEND, 'node_modules/mysql2/promise'));
  const { IsolatedStudyDb } = require(path.join(CODE_BACKEND, 'scripts/manual/compare_study_context'));

  const conn = await mysql.createConnection({
    host: process.env.HPA_DB_HOST,
    user: process.env.HPA_DB_USER,
    password: process.env.HPA_DB_PASS,
    database: process.env.HPA_DB_NAME,
  });

  try {
    await conn.query('START TRANSACTION READ ONLY');
    const db = new IsolatedStudyDb(conn);
    const { initializeInferenceGateway, inference, getActiveModel } = require(path.join(CODE_BACKEND, 'src/inference/gateway'));
    const gateway = await initializeInferenceGateway(db);
    await require(path.join(CODE_BACKEND, 'src/policy/config')).initializePlatformConfig(db);
    const workspaceStore = require(path.join(CODE_BACKEND, 'src/system/aso/workspaceStore'));
    const localData = require(path.join(CODE_BACKEND, 'src/hpa/localData')).localData;
    const duckStore = require(path.join(CODE_BACKEND, 'src/hpa/duckStore')).duckStore;
    localData.configure({ root: DATA_LOCAL, db });

    const metaPath = path.join(DATA_LOCAL, 'hpa-25.1.duckdb.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    await duckStore.connect(DATA_LOCAL, '25.1', meta);

    const orchestrator = require(path.join(CODE_BACKEND, 'src/system/orchestrator'));
    const { ANSWERED_PREFIX } = require(path.join(CODE_BACKEND, 'src/system/agents/clarify'));
    const { sys1, sys2 } = extractRoutePrompts(path.join(CODE_BACKEND, 'src/http/routes/query.js'), orchestrator, ANSWERED_PREFIX);

    if (md5(sys1) !== freeze.controller_messages.new.sys1_md5 || md5(sys2) !== freeze.controller_messages.new.sys2_md5) {
      throw new Error(`Controller message MD5 mismatch vs freeze.json! got ${md5(sys1)} / ${md5(sys2)}`);
    }

    const model = await gateway.loadModel(values.model);
    if (!model) throw new Error(`Model not found: ${values.model}`);

    // Build task list from frozen pairs_16.json (taken=true) + known_items.json
    const pairs24 = JSON.parse(fs.readFileSync(path.join(INPUTS_DIR, 'pairs_16.json'), 'utf8'));
    const known = JSON.parse(fs.readFileSync(path.join(INPUTS_DIR, 'known_items.json'), 'utf8'));
    const tasks = [];
    if (values.set === 'all' || values.set === 'blind') {
      for (const p of pairs24) {
        if (values.forms === 'both' || values.forms === 'ambiguous') {
          tasks.push({ set: 'blind', item: p.item, form: 'ambiguous', prompt: p.ambiguous, open_choice: p.open_choice });
        }
        if (values.forms === 'both' || values.forms === 'explicit') {
          tasks.push({ set: 'blind', item: p.item, form: 'explicit', prompt: p.explicit, open_choice: p.open_choice });
        }
      }
    }
    if (values.set === 'all' || values.set === 'known') {
      for (const k of known) {
        if (values.forms === 'both' || values.forms === 'ambiguous') {
          tasks.push({ set: 'known', item: k.item, form: 'ambiguous', prompt: k.ambiguous, open_choice: k.open_choice });
        }
        if (values.forms === 'both' || values.forms === 'explicit') {
          tasks.push({ set: 'known', item: k.item, form: 'explicit', prompt: k.explicit, open_choice: k.open_choice });
        }
      }
    }

    const wantedItems = values.items === 'all' ? null : new Set(values.items.split(',').map(s => s.trim()));
    const filtered = wantedItems ? tasks.filter(t => wantedItems.has(t.item)) : tasks;

    const outBase = path.join(EVAL_DIR, 'runs', values.phase, values.model);
    await fsp.mkdir(outBase, { recursive: true, mode: 0o700 });

    console.log(`[eval] phase=${values.phase} model=${values.model} commit=${commitShort} tasks=${filtered.length}`);

    for (const task of filtered) {
      const outFile = path.join(outBase, `${task.item}_${task.form}.json`);
      if (fs.existsSync(outFile)) {
        console.log(`  SKIP existing ${task.item}_${task.form}`);
        continue;
      }

      if (values.phase === 'turn1') {
        const t0 = Date.now();
        const base = [
          { role: 'system', content: sys1 },
          { role: 'user', content: task.prompt },
        ];
        const routerResp = await gateway.runWithActiveModel(model, () =>
          inference.withContext({ purpose: 'router', reasoningEffort: EFFORT }, () =>
            inference.chat.completions.create({
              messages: [...base, { role: 'system', content: sys2 }],
              stream: false,
              tools: orchestrator.getToolSpecs(),
              tool_choice: 'auto',
            })
          )
        );
        const msg = routerResp?.choices?.[0]?.message || {};
        const tc = (msg.tool_calls || [])[0] || null;
        const toolName = tc?.function?.name || 'none';
        let toolArgs = {};
        try { toolArgs = JSON.parse(tc?.function?.arguments || '{}'); } catch { toolArgs = { _raw: tc?.function?.arguments }; }
        const asked = toolName === 'clarify_hpa' ? 1 : 0;

        appendLedger({
          kind: 'router_turn1', commit: commitShort, set: task.set, item: task.item, form: task.form,
          model: values.model, tool: toolName, asked, duration_ms: Date.now() - t0,
        });

        const rec = {
          phase: 'turn1',
          commit: commitShort,
          set: task.set,
          item: task.item,
          form: task.form,
          model: values.model,
          prompt: task.prompt,
          router: { tool: toolName, args: toolArgs, asked, raw_content: msg.content || null, finish_reason: routerResp?.choices?.[0]?.finish_reason || null },
          final_tool: toolName,
          handover_to_aso: false,
          clarify: null,
          tool_result: null,
          synthesis: null,
          error: null,
          seconds: null,
        };

        try {
          if (toolName === 'clarify_hpa') {
            const c0 = Date.now();
            const execRes = await gateway.runWithActiveModel(model, () =>
              inference.withContext({ purpose: 'agent', agentKey: 'clarify_hpa', reasoningEffort: EFFORT }, () =>
                orchestrator.execute('clarify_hpa', toolArgs, { rawQuery: task.prompt, history: null, db, visitorId: 1 })
              )
            );
            rec.clarify = execRes.result || null;
            appendLedger({
              kind: 'clarify', commit: commitShort, set: task.set, item: task.item, form: task.form,
              model: values.model, questions: (rec.clarify?.questions || []).length, duration_ms: Date.now() - c0,
            });
            rec.synthesis = await synthesizeAnswer({
              gateway, inference, getActiveModel, model, base, toolCall: tc, toolName: 'clarify_hpa', toolResult: execRes,
            });
          } else if (toolName !== 'none') {
            const wsDir = path.join(EVAL_DIR, 'runs/workspaces/turn1', values.model, `${task.item}_${task.form}`);
            let { execRes, steps, durationMs } = await executeDataTool({
              gateway, inference, orchestrator, workspaceStore, db, model,
              toolName, toolArgs, rawQuery: task.prompt, historyText: null, wsDir,
            });
            let activeToolName = toolName;
            let activeToolCall = tc;
            const study = orchestrator.studyForUnexpressible(activeToolName, execRes?.result, { userText: task.prompt, searchGoal: toolArgs.goal });
            if (study) {
              rec.handover_to_aso = true;
              activeToolName = study.name;
              activeToolCall = { id: 'study-after-search', type: 'function', function: { name: study.name, arguments: JSON.stringify(study.args) } };
              const wsDir2 = path.join(EVAL_DIR, 'runs/workspaces/turn1', values.model, `${task.item}_${task.form}_aso`);
              const res2 = await executeDataTool({
                gateway, inference, orchestrator, workspaceStore, db, model,
                toolName: study.name, toolArgs: study.args, rawQuery: task.prompt, historyText: null, wsDir: wsDir2,
              });
              execRes = res2.execRes;
              steps = [...steps, ...res2.steps];
              durationMs += res2.durationMs;
            }
            rec.final_tool = activeToolName;
            rec.tool_result = {
              status: execRes?.status || execRes?.result?.status || 'ok',
              summary_md: execRes?.summary_md || execRes?.result?.summary_md || null,
              result: execRes?.result || null,
              steps_count: steps.length,
              duration_ms: durationMs,
            };
            appendLedger({
              kind: 'agent_turn1', commit: commitShort, set: task.set, item: task.item, form: task.form,
              model: values.model, tool: activeToolName, handover: rec.handover_to_aso,
              status: rec.tool_result.status, duration_ms: durationMs,
            });
            rec.synthesis = await synthesizeAnswer({
              gateway, inference, getActiveModel, model, base,
              toolCall: activeToolCall, toolName: activeToolName, toolResult: execRes,
            });
          } else {
            const resp = await gateway.runWithActiveModel(model, () =>
              inference.withContext({ purpose: 'answer', reasoningEffort: EFFORT }, () =>
                inference.chat.completions.create({
                  messages: [
                    ...base,
                    { role: 'system', content: `Provide a concise, polite final answer. Do not mention tools or making a plan. If the request is outside the scope above, reply only with: "${orchestrator.OUT_OF_SCOPE_REPLY}"` },
                  ],
                  stream: false,
                })
              )
            );
            rec.synthesis = {
              text: String(resp?.choices?.[0]?.message?.content || '').trim(),
              finish_reason: resp?.choices?.[0]?.finish_reason || null,
            };
          }
        } catch (err) {
          rec.error = String(err?.message || err);
          appendLedger({
            kind: 'error_turn1', commit: commitShort, set: task.set, item: task.item, form: task.form,
            model: values.model, tool: toolName, error: rec.error,
          });
        }

        rec.seconds = Number(((Date.now() - t0) / 1000).toFixed(2));
        await fsp.writeFile(outFile, JSON.stringify(rec, null, 2), { mode: 0o600 });
        console.log(`  DONE turn1 ${task.item}_${task.form}: router=${toolName} final=${rec.final_tool} err=${rec.error || 'none'} (${rec.seconds}s)`);
      } else {
        // phase === 'turn2': only run for items that got a questionnaire in turn1 AND have a frozen reply file
        const t1Path = path.join(EVAL_DIR, 'runs/turn1', values.model, `${task.item}_${task.form}.json`);
        const replyPath = path.join(EVAL_DIR, 'runs/replies', values.model, `${task.item}_${task.form}.json`);
        if (!fs.existsSync(t1Path) || !fs.existsSync(replyPath)) continue;
        const t1 = JSON.parse(fs.readFileSync(t1Path, 'utf8'));
        const reply = JSON.parse(fs.readFileSync(replyPath, 'utf8'));
        if (!reply.formatted_answers) continue;

        const t0 = Date.now();
        const assistantClarifyText = (t1.synthesis?.text || "I'm sorry, I couldn't generate a response.").trim();
        const base = [
          { role: 'system', content: sys1 },
          { role: 'user', content: task.prompt },
          { role: 'assistant', content: assistantClarifyText },
          { role: 'user', content: reply.formatted_answers },
        ];
        const tools = isQuestionnaireAnswer(base, ANSWERED_PREFIX)
          ? orchestrator.getToolSpecs().filter(t => t?.function?.name !== 'clarify_hpa')
          : orchestrator.getToolSpecs();

        const routerResp = await gateway.runWithActiveModel(model, () =>
          inference.withContext({ purpose: 'router', reasoningEffort: EFFORT }, () =>
            inference.chat.completions.create({
              messages: [...base, { role: 'system', content: sys2 }],
              stream: false,
              tools,
              tool_choice: 'auto',
            })
          )
        );
        const msg = routerResp?.choices?.[0]?.message || {};
        const tc = (msg.tool_calls || [])[0] || null;
        const toolName = tc?.function?.name || 'none';
        let toolArgs = {};
        try { toolArgs = JSON.parse(tc?.function?.arguments || '{}'); } catch { toolArgs = { _raw: tc?.function?.arguments }; }

        appendLedger({
          kind: 'router_turn2', commit: commitShort, set: task.set, item: task.item, form: task.form,
          model: values.model, tool: toolName, duration_ms: Date.now() - t0,
        });

        const historyText = [
          `user: ${String(task.prompt || '').slice(0, 400)}`,
          `assistant: ${String(assistantClarifyText || '').slice(0, 400)}`,
        ].join('\n');

        const rec = {
          phase: 'turn2',
          commit: commitShort,
          set: task.set,
          item: task.item,
          form: task.form,
          model: values.model,
          prompt: task.prompt,
          reply_text: reply.formatted_answers,
          router: { tool: toolName, args: toolArgs, raw_content: msg.content || null, finish_reason: routerResp?.choices?.[0]?.finish_reason || null },
          final_tool: toolName,
          handover_to_aso: false,
          tool_result: null,
          synthesis: null,
          error: null,
          seconds: null,
        };

        try {
          if (toolName !== 'none') {
            const wsDir = path.join(EVAL_DIR, 'runs/workspaces/turn2', values.model, `${task.item}_${task.form}`);
            let { execRes, steps, durationMs } = await executeDataTool({
              gateway, inference, orchestrator, workspaceStore, db, model,
              toolName, toolArgs, rawQuery: reply.formatted_answers, historyText, wsDir,
            });
            let activeToolName = toolName;
            let activeToolCall = tc;
            const study = orchestrator.studyForUnexpressible(activeToolName, execRes?.result, { userText: reply.formatted_answers, searchGoal: toolArgs.goal });
            if (study) {
              rec.handover_to_aso = true;
              activeToolName = study.name;
              activeToolCall = { id: 'study-after-search', type: 'function', function: { name: study.name, arguments: JSON.stringify(study.args) } };
              const wsDir2 = path.join(EVAL_DIR, 'runs/workspaces/turn2', values.model, `${task.item}_${task.form}_aso`);
              const res2 = await executeDataTool({
                gateway, inference, orchestrator, workspaceStore, db, model,
                toolName: study.name, toolArgs: study.args, rawQuery: reply.formatted_answers, historyText, wsDir: wsDir2,
              });
              execRes = res2.execRes;
              steps = [...steps, ...res2.steps];
              durationMs += res2.durationMs;
            }
            rec.final_tool = activeToolName;
            rec.tool_result = {
              status: execRes?.status || execRes?.result?.status || 'ok',
              summary_md: execRes?.summary_md || execRes?.result?.summary_md || null,
              result: execRes?.result || null,
              steps_count: steps.length,
              duration_ms: durationMs,
            };
            appendLedger({
              kind: 'agent_turn2', commit: commitShort, set: task.set, item: task.item, form: task.form,
              model: values.model, tool: activeToolName, handover: rec.handover_to_aso,
              status: rec.tool_result.status, duration_ms: durationMs,
            });
            rec.synthesis = await synthesizeAnswer({
              gateway, inference, getActiveModel, model, base,
              toolCall: activeToolCall, toolName: activeToolName, toolResult: execRes,
            });
          } else {
            const resp = await gateway.runWithActiveModel(model, () =>
              inference.withContext({ purpose: 'answer', reasoningEffort: EFFORT }, () =>
                inference.chat.completions.create({
                  messages: [
                    ...base,
                    { role: 'system', content: `Provide a concise, polite final answer. Do not mention tools or making a plan. If the request is outside the scope above, reply only with: "${orchestrator.OUT_OF_SCOPE_REPLY}"` },
                  ],
                  stream: false,
                })
              )
            );
            rec.synthesis = {
              text: String(resp?.choices?.[0]?.message?.content || '').trim(),
              finish_reason: resp?.choices?.[0]?.finish_reason || null,
            };
          }
        } catch (err) {
          rec.error = String(err?.message || err);
          appendLedger({
            kind: 'error_turn2', commit: commitShort, set: task.set, item: task.item, form: task.form,
            model: values.model, tool: toolName, error: rec.error,
          });
        }

        rec.seconds = Number(((Date.now() - t0) / 1000).toFixed(2));
        await fsp.writeFile(outFile, JSON.stringify(rec, null, 2), { mode: 0o600 });
        console.log(`  DONE turn2 ${task.item}_${task.form}: router=${toolName} final=${rec.final_tool} err=${rec.error || 'none'} (${rec.seconds}s)`);
      }
    }
  } finally {
    await conn.end();
  }
}

main().catch(e => { console.error(e); process.exit(1); });
