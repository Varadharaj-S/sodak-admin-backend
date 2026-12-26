// Iterator pattern for every list endpoint. Callers use hasNext()/next() and never see SQL, pages or cursors.
// Pages are fetched lazily with keyset (cursor) pagination, which stays fast on large tables, unlike OFFSET.
//   fetchPage(cursor, pageSize) -> rows        cursorOf(row) -> the value to resume after
export class KeysetIterator {
  constructor(fetchPage, { cursorOf, pageSize = 20, cursor = null } = {}) {
    this.fetchPage = fetchPage;
    this.cursorOf = cursorOf;
    this.pageSize = pageSize;
    this.cursor = cursor;
    this.buffer = [];
    this.exhausted = false;
  }

  async hasNext() {
    if (this.buffer.length) return true;
    if (this.exhausted) return false;
    const rows = await this.fetchPage(this.cursor, this.pageSize);
    if (rows.length < this.pageSize) this.exhausted = true;
    this.buffer = rows;
    return rows.length > 0;
  }

  async next() {
    if (!(await this.hasNext())) throw new Error('No more items');
    const item = this.buffer.shift();
    this.cursor = this.cursorOf(item);
    return item;
  }

  // Convenience: take up to `limit` items and report where the next page starts.
  async page(limit = this.pageSize) {
    const items = [];
    while (items.length < limit && (await this.hasNext())) items.push(await this.next());
    return { items, nextCursor: (await this.hasNext()) ? this.cursor : null };
  }
}
