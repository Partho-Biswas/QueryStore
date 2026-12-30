const library = require('../public/vendor/sql-formatter/sql-formatter.min.js');
const { formatSql } = require('../public/format-sql');

const format = (sql) => formatSql(sql, library);
const squeeze = (sql) => sql.replace(/\s+/g, '');

it('puts each part on its own line', () => {
    expect(format('select a,b from t where x=1;')).toBe('select\n    a,\n    b\nfrom\n    t\nwhere\n    x = 1;');
});

it('gives the same result when used twice', () => {
    const once = format("select a, count(*) from t where b in (1,2) group by a having count(*)>1 order by a");
    expect(format(once)).toBe(once);
});

// Every part listed here must come out unbroken
it.each([
    ["select 'a  b', 'it''s' from t", ["'a  b'", "'it''s'"]],
    ['select [first name] from [my table] where id=@id', ['[first name]', '[my table]', '@id']],
    ['select `a b` from t limit 1', ['`a b`']],
    ['select * from #temp where x=1', ['#temp']],
    ["select a->>'k', b::int from t where c<>1 and d||e='x'", ['->>', '::int', '<>', '||']],
    ["select N'text' from t where x=1e-5", ["N'text'", '1e-5']],
    ['select 1 -- why  not\nfrom t', ['-- why  not\n']],
    ['SELECT 1 # note\nFROM t', ['# note\n']],
    ['select a from t where b=:p and c=? and d=$1', [':p', '$1']],
])('does not break %j', (sql, parts) => {
    const formatted = format(sql);
    expect(squeeze(formatted)).toBe(squeeze(sql));
    for (const part of parts) expect(formatted).toContain(part);
});

it('gives nothing for text that is not SQL', () => {
    expect(format('const x = () => { return 1; }')).toBeNull();
});

it('gives nothing when the library changes more than spaces', () => {
    const broken = (result) => formatSql("select @id, 'a b' from t", { format: () => result });
    expect(broken("select @id, 'a b' from t")).not.toBeNull();
    expect(broken("select @ id, 'a b' from t")).toBeNull();
    expect(broken("select @id, 'a  b' from t")).toBeNull();
    expect(broken("SELECT @id, 'a b' FROM t")).toBeNull();
});
