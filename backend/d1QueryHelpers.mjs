// Cloudflare D1 enforces a maximum of 100 bound parameters per SQL statement.
// Chunk IN (...) queries to <= 100 (default 90 to leave headroom for extra params).
export const D1_MAX_BIND_PARAMS = 100;
export const D1_SAFE_IN_CHUNK_SIZE = 90;

export function chunkArray(values, chunkSize = D1_SAFE_IN_CHUNK_SIZE) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const size = Math.max(1, Math.min(Number(chunkSize) || D1_SAFE_IN_CHUNK_SIZE, D1_MAX_BIND_PARAMS));
  const chunks = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

export async function queryAllByIdChunks(db, buildSql, ids, chunkSize = D1_SAFE_IN_CHUNK_SIZE) {
  const chunks = chunkArray(ids, chunkSize);
  if (chunks.length === 0) return [];
  const allRows = [];
  for (const chunk of chunks) {
    const placeholders = chunk.map(() => '?').join(',');
    const sql = buildSql(placeholders);
    const { results } = await db.prepare(sql).bind(...chunk).all();
    if (Array.isArray(results) && results.length > 0) {
      allRows.push(...results);
    }
  }
  return allRows;
}
