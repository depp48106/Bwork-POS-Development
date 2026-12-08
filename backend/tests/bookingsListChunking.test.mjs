import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  D1_MAX_BIND_PARAMS,
  D1_SAFE_IN_CHUNK_SIZE,
  chunkArray,
  queryAllByIdChunks
} from '../d1QueryHelpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');

function createStrictD1Mock(rowsByBookingId) {
  const bindCounts = [];
  return {
    bindCounts,
    prepare(sql) {
      return {
        bind(...args) {
          bindCounts.push(args.length);
          if (args.length > D1_MAX_BIND_PARAMS) {
            throw new Error(`D1_ERROR: too many SQL variables (${args.length} > ${D1_MAX_BIND_PARAMS})`);
          }
          return {
            async all() {
              const results = [];
              for (const id of args) {
                const rows = rowsByBookingId.get(id) || [];
                results.push(...rows);
              }
              return { results };
            }
          };
        }
      };
    }
  };
}

test('D1 IN-clause chunking handles 100, 101, and 150 booking IDs without exceeding 100 binds', async (t) => {
  for (const total of [100, 101, 150]) {
    await t.test(`total=${total} bookings`, async () => {
      const ids = Array.from({ length: total }, (_, i) => i + 1);
      const rowsByBookingId = new Map(
        ids.map((id) => [
          id,
          [
            { id: id * 10 + 1, booking_id: id, room_name: `Room-${id}` },
            { id: id * 10 + 2, booking_id: id, room_name: `Room-${id}-B` }
          ]
        ])
      );
      const mockDb = createStrictD1Mock(rowsByBookingId);
      const rows = await queryAllByIdChunks(
        mockDb,
        (placeholders) => `SELECT * FROM booking_items WHERE booking_id IN (${placeholders}) ORDER BY bi.id ASC`,
        ids
      );

      assert.equal(rows.length, total * 2);
      assert.ok(mockDb.bindCounts.every((c) => c <= D1_MAX_BIND_PARAMS), `Every chunk must bind <= 100 params: ${mockDb.bindCounts}`);
      assert.ok(mockDb.bindCounts.every((c) => c <= D1_SAFE_IN_CHUNK_SIZE));
      assert.equal(mockDb.bindCounts.reduce((a, b) => a + b, 0), total);
    });
  }

  await t.test('chunkArray clamps oversized chunkSize to D1_MAX_BIND_PARAMS (100)', () => {
    const ids = Array.from({ length: 150 }, (_, i) => i + 1);
    const chunks = chunkArray(ids, 200);
    assert.deepEqual(chunks.map((c) => c.length), [100, 50]);
  });

  await t.test('worker.js GET /api/bookings uses queryAllByIdChunks for both booking_items and slip_verifications', () => {
    const getStart = workerSrc.indexOf("if (pathname === '/api/bookings' && method === 'GET')");
    const postStart = workerSrc.indexOf("if (pathname === '/api/bookings' && method === 'POST')");
    const section = workerSrc.slice(getStart, postStart);
    assert.ok(section.includes('queryAllByIdChunks'), 'GET /api/bookings must use queryAllByIdChunks');
    assert.ok(section.includes('FROM booking_items bi'), 'Must query booking_items');
    assert.ok(section.includes('FROM slip_verifications'), 'Must query slip_verifications');
    assert.ok(!section.includes('.bind(...bookingIds)'), 'Must NOT bind unchunked bookingIds');
  });
});
