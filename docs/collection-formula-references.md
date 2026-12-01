# Collection formula references

In a Formula field, choose a relation under **Related table fields**, then click a target field to insert it. For example, `{Institution}.{Email}` reads Email from the records linked by Institution. `{Institution}.Email` also works for identifier-shaped names; braces support spaces and punctuation. References retain stable field IDs, so renaming either field keeps the formula working.

A related reference returns a flat list, even for one linked record. With no links it returns an empty list. Use `JOIN(", ", {Institution}.{Email})` for text, `SUM({Institution}.{Balance})` for totals, or `LEN({Institution}.{Email})` to count returned entries. `AVG`, `MIN` and `MAX` also accept lists. Blank numeric entries are omitted from aggregates; SUM of an empty list is zero. A single returned value can be used in scalar arithmetic or comparisons; multiple numeric values require an aggregate. `ISBLANK` treats an empty list or a list of blank values as blank.

References support title (`{Institution}.{title}`), text, number, date, URL, email, checkbox, select, multi-select and formula fields. Selects return option names. Each reference traverses one record relation; target formula fields may reference other formulas. Issue relations and direct multi-hop paths are unavailable. Formula results are read-only and calculated on request rather than saved into source records. Linked changes refresh open web and desktop collection views.

Each reader needs access to every referenced table, including a delegated task's originator. Missing, archived, deleted or inaccessible dependencies produce `#REF!`; `IFERROR` can provide a fallback. Saving a circular dependency is rejected, including concurrent edits across tables. Runtime cycle guards also protect existing malformed configurations.

Evaluation is bounded to 64 tables, 10,000 related records, eight lookup levels, 100,000 formula evaluations per response, 2,500 entries per result and 8 KiB of result JSON. Exceeding a resource limit produces `#VALUE!`. No database migration is required.
