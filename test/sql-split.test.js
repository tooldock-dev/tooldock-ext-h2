'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitSql, statementAt, bindNames } = require('../backend/sql-split');

describe('h2 sql-split', () => {
  it('splits statements while respecting strings, dollar-quotes, and comments', () => {
    const sql = `
      -- ; ignored
      SELECT 'a;b' FROM DUAL;
      SELECT $$hello;world$$ AS x;
      /* ; ignored */
      SELECT 1; SELECT 2;
    `;
    const list = splitSql(sql);
    assert.equal(list.length, 4);
    assert.equal(list[1].sql, 'SELECT $$hello;world$$ AS x');
  });

  it('finds statement at cursor and extracts bind names', () => {
    const sql = 'SELECT * FROM users WHERE id = :id AND role = :role;';
    assert.ok(statementAt(sql, 5));
    assert.deepEqual(bindNames(sql), ['id', 'role']);
    assert.deepEqual(bindNames("SELECT ':no', \"a:b\" FROM t WHERE x = :x AND y = :X"), ['x']);
  });
});
