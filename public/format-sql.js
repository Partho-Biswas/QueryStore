// Tidies up SQL by changing only spaces and line breaks. Used by the "Format SQL" buttons.

// The kinds of SQL to try, in this order. MySQL comes early because only it reads # as the start of a comment;
// another kind could pull the next line into that comment.
const SQL_LANGUAGES = ['sql', 'mysql', 'postgresql', 'transactsql', 'plsql', 'sqlite', 'bigquery', 'snowflake'];

// Everything where a changed space or line break would change what the SQL does
const fragileParts = (sql) => [
    /'(?:[^']|'')*'/g, // text values
    /"[^"]*"|`[^`]*`|\[[a-z_][\w ]*\]/gi, // names in quotes or brackets
    /--.*$/gm, // comments that end with the line
    /[@:$#]+\w+/g, // variables and temporary tables, such as @id, :id, $1, and #temp
    /\b(?:[nebxrq]|u&)'/gi, // letters that belong to the text value after them, such as N'text'
    /\d+e[-+]?\d+/gi, // numbers such as 1e-5
    /->>|#>>|->|#>|::|:=|\|\||&&|<=>|<=|>=|<>|!=|!~\*?|~\*|@>|<@|\?\||\?&|@@|=>|--|\/\*|\*\//g, // signs that belong together
].map((pattern) => (sql.match(pattern) || []).map((part) => part.trimEnd()));

const isSameSql = (before, after) =>
    before.replace(/\s/g, '') === after.replace(/\s/g, '')
    && JSON.stringify(fragileParts(before)) === JSON.stringify(fragileParts(after));

// Returns the tidy SQL, or null when it cannot be formatted safely (for example because it is not SQL)
function formatSql(sql, library = globalThis.sqlFormatter) {
    for (const language of SQL_LANGUAGES) {
        try {
            const formatted = library.format(sql, { language, tabWidth: 4 });
            if (isSameSql(sql, formatted)) return formatted;
        } catch {
            // This kind of SQL does not know something in the text; try the next one
        }
    }
    return null;
}

if (typeof module !== 'undefined') module.exports = { formatSql }; // for the tests
