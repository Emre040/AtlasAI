'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createUuidV7 } = require('../../shared/ids');
const { checkRow, parseTableColumns } = require('../columnRules');

const REQUEST_EVENTS = '`atlasai`.`request_events`';
const BOT_DETECTIONS = '`atlasai`.`request_event_bot_detections`';
const VISITORS = '`atlasai`.`visitors`';
const IP_COLUMNS = new Set([
  'client_ip',
  'cf_connecting_ip',
  'cf_connecting_ipv6',
  'cf_pseudo_ipv4',
  'cf_true_client_ip'
]);
// Known only once the response has been sent; NULL while the request is in flight.
const RESPONSE_COLUMNS = ['response_status', 'response_body_bytes', 'response_content_type', 'duration_us'];
// What each request_events column accepts, from the schema itself, so a header value the column
// cannot hold (a long or non-ASCII header, an unknown method) is fixed or left out and named in
// the log, rather than the whole row failing with WARN_DATA_TRUNCATED.
const COLUMN_RULES = parseTableColumns(
  fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'),
  'request_events'
);

// The request row cannot be written because a column that must have a value got none it can hold.
class RequestEventSkipped extends Error {
  constructor(blocked) {
    super(`Request event not written: ${blocked.map(item => `${item.column} (${item.reason})`).join(', ')}`);
    this.code = 'REQUEST_EVENT_SKIPPED';
    this.blocked = blocked;
  }
}

class RequestEventRepository {
  constructor(db) {
    this.db = db;
  }

  // Inserts the request as soon as it arrives so runs and inference calls made while serving it
  // can reference the row. `finish` fills in the response columns and the visitor later.
  //
  // `publicId` ({ bytes, text } from createUuidV7) is the request's id: the middleware makes it
  // first so the same id is in the response header and every log line of the request. The
  // answer lists any column whose value had to be fixed (`adjustments`, column and reason only).
  async begin(context, receivedUnixMs, publicId = createUuidV7()) {
    const checked = checkRow(COLUMN_RULES, { ...context.values, received_unix_ms: receivedUnixMs });
    if (checked.blocked.length) throw new RequestEventSkipped(checked.blocked);
    const fields = {
      public_id: publicId.bytes,
      visitor_id: null,
      auth_session_id: null,
      ...checked.values,
      received_unix_ms: receivedUnixMs
    };
    for (const name of RESPONSE_COLUMNS) fields[name] = null;
    const entries = Object.entries(fields);
    const columns = entries.map(([name]) => `\`${name}\``).join(', ');
    const placeholders = entries
      .map(([name]) => IP_COLUMNS.has(name) ? 'INET6_ATON(?)' : '?')
      .join(', ');
    const params = entries.map(([, value]) => value);

    return this.db.transaction(async tx => {
      const [result] = await tx.execute(
        `INSERT INTO ${REQUEST_EVENTS} (${columns}) VALUES (${placeholders})`,
        params
      );
      for (const detectionId of context.botDetectionIds) {
        await tx.execute(
          `INSERT INTO ${BOT_DETECTIONS} (request_event_id, detection_id) VALUES (?, ?)`,
          [result.insertId, detectionId]
        );
      }
      return { id: result.insertId, publicId: publicId.text, adjustments: checked.adjustments };
    });
  }

  // The policy layer counts a visitor's requests while they are still in flight, so the visitor
  // is attached as soon as authentication has resolved rather than only at finish.
  async attachVisitor(requestEventId, visitorId) {
    await this.db.execute(
      `UPDATE ${REQUEST_EVENTS} SET visitor_id = ? WHERE id = ? AND visitor_id IS NULL`,
      [visitorId, requestEventId]
    );
  }

  async finish(requestEventId, context, auth = null) {
    const checked = checkRow(COLUMN_RULES, {
      response_status: context.values.response_status ?? null,
      response_body_bytes: context.values.response_body_bytes ?? null,
      response_content_type: context.values.response_content_type ?? null,
      duration_us: context.values.duration_us ?? null,
      route_key: context.values.route_key ?? null
    });
    const values = { ...context.values, ...checked.values };
    await this.db.transaction(async tx => {
      // The visitor row first, then the request row. Two requests of one visitor that finish at
      // the same moment (the browser sends several at once) then take turns on the visitor row.
      // In the other order each first took a shared lock on it (the foreign key check of
      // request_events.visitor_id), then both waited to make it exclusive for the counter:
      // ER_LOCK_DEADLOCK. The visitor row is the only row both transactions touch.
      if (auth?.visitorId) {
        await tx.execute(
          `UPDATE ${VISITORS}
              SET last_seen_unix_ms = GREATEST(last_seen_unix_ms, ?),
                  request_count = request_count + 1,
                  revision = revision + 1
            WHERE id = ?`,
          [values.received_unix_ms, auth.visitorId]
        );
      }
      // route_key is only known once Express has matched the route, so it is filled here.
      await tx.execute(
        `UPDATE ${REQUEST_EVENTS}
            SET response_status = ?, response_body_bytes = ?, response_content_type = ?,
                duration_us = ?, route_key = ?, visitor_id = ?, auth_session_id = ?
          WHERE id = ?`,
        [
          values.response_status ?? null,
          values.response_body_bytes ?? null,
          values.response_content_type ?? null,
          values.duration_us ?? null,
          values.route_key ?? null,
          auth?.visitorId || null,
          auth?.sessionId || null,
          requestEventId
        ]
      );
    });
    return { adjustments: checked.adjustments };
  }
}

module.exports = { RequestEventRepository, RequestEventSkipped, COLUMN_RULES };
