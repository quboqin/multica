# Collection view operations

Collection tables on web and desktop support these operations:

- Delete a saved view using its trash button. The view owner can delete it; workspace owners and admins can also delete workspace-shared views. Confirming waits for the server before returning to All records. Records and fields are preserved.
- Choose **Sort → Manual order**, then drag a row by its handle. Use **Alt + Up/Down** on the handle for keyboard movement. Ordering is shared by table views using manual order, persists after reload, and moves only siblings without changing parent links. New records appear first. Field-sorted views disable row movement.
- For select, multi-select and checkbox fields, choose **Empty** in the value picker with **is** or **Does not equal** to match empty or populated records. Filter with **Does not equal**, **Contains** for text, URL and Email fields, **Is empty**, and **Is not empty**. Empty includes missing values, JSON null, empty strings and empty lists; false and zero remain populated values. Inequality includes empty records unless the comparison itself is empty.
- Relation filters select a record or task by name. Equality includes rows linked to that target; inequality includes rows without it. **Empty** and **Is empty** consider only live, readable targets. Saved views keep the selected target ID and reload its current label.
- Formula filters compare current computed values before pagination and group counting. Text containment is case insensitive and treats `%` and `_` literally; equality and numeric comparisons can match any member of a lookup list. Inequality excludes a row if any member matches. Empty lists and lists of blank values are empty; zero and false are populated. Formula errors do not match value or empty conditions. Queries that exceed calculation budgets fail explicitly with a request to narrow the search or other filters.
- Trees expand by default, loading all root pages and descendants, including paginated child branches. Use **Expand all** to reopen the entire tree after collapsing it. **Collapse all** cancels further expansion and collapses the tree. Failed branches retain their retry controls. Search, filters and grouping retain their flat matching-record behavior.
- Drag a grouped table’s group handle to reorder sections, or press **Alt + Up/Down** on it. Each grouping field keeps its own order in the view. Reload preserves the order; **Save view** or **Save to view** includes it in the saved view. Newly introduced groups append after the existing order, including the empty group.
- Title cells use the available column width; hover and keyboard focus reveal row actions without reserving empty space beside the text.
- Type an unknown name in a single-select or multi-select picker and choose **Create**. The new option is selected immediately after creation; multi-select preserves existing selections. Names are trimmed and reused case-insensitively, existing option IDs stay intact, and the existing 50-option limit applies. Failed creation keeps the typed name available for retry. The same picker is used in the table, record panel and batch editor.

No database migration is needed: manual order uses the existing `record.position` column. Requests without an explicit sort keep their established API order; the new UI explicitly requests `sort_by=position` for manual order.

## Bidirectional table relations

When creating a **Relation** field that points to a table, **Create reverse relation** is enabled by default. Its field name defaults to the source table name (up to 32 characters) and can be edited. Disable it for a one-way relation. Task relations and existing one-way fields keep their current behavior.

Creating the pair requires edit access to both tables, distinct available field names, and room within each table's 50-field limit (two free slots for a relation within the same table). Both fields are created in one transaction; a name conflict or limit failure leaves neither field behind.

Adding or removing a link from either field updates both cells atomically, including revisions and live updates. Each side permits at most 50 links; a full reverse cell rejects the entire addition. Editing a pair requires edit access to the source table and read access to the selected target, as with ordinary relations. Pair creation explicitly establishes this synchronization; read-only access to the target does not permit editing that table directly.

Both fields support formulas, filters, grouping and backlinks like other relation fields. Archiving either field hides that column without removing its pairing or values; edits through the visible side continue to synchronize the archived side. Trashed records retain missing-target links until restored or unlinked. Renaming either field does not break the pair.

API: `POST /api/collections/:id/fields` accepts `reverse_relation: { "name": "Orders" }` with the usual record relation config. The response includes `config.relation.reciprocal_field_id`. Omit `reverse_relation` for the existing one-way contract; reciprocal IDs are server-assigned.
