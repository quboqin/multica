# Collection view operations

Collection tables on web and desktop support these operations:

- Delete a saved view using its trash button. The view owner can delete it; workspace owners and admins can also delete workspace-shared views. Confirming waits for the server before returning to All records. Records and fields are preserved.
- Choose **Sort → Manual order**, then drag a row by its handle. Use **Alt + Up/Down** on the handle for keyboard movement. Ordering is shared by table views using manual order, persists after reload, and moves only siblings without changing parent links. New records appear first. Field-sorted views disable row movement.
- For select, multi-select and checkbox fields, choose **Empty** in the value picker with **is** or **Does not equal** to match empty or populated records. Filter with **Does not equal**, **Contains** for text, URL and Email fields, **Is empty**, and **Is not empty**. Empty includes missing values, JSON null, empty strings and empty lists; false and zero remain populated values. Inequality includes empty records unless the comparison itself is empty.
- Trees expand by default, loading all root pages and descendants, including paginated child branches. Use **Expand all** to reopen the entire tree after collapsing it. **Collapse all** cancels further expansion and collapses the tree. Failed branches retain their retry controls. Search, filters and grouping retain their flat matching-record behavior.
- Drag a grouped table’s group handle to reorder sections, or press **Alt + Up/Down** on it. Each grouping field keeps its own order in the view. Reload preserves the order; **Save view** or **Save to view** includes it in the saved view. Newly introduced groups append after the existing order, including the empty group.
- Title cells use the available column width; hover and keyboard focus reveal row actions without reserving empty space beside the text.
- Type an unknown name in a single-select or multi-select picker and choose **Create**. The new option is selected immediately after creation; multi-select preserves existing selections. Names are trimmed and reused case-insensitively, existing option IDs stay intact, and the existing 50-option limit applies. Failed creation keeps the typed name available for retry. The same picker is used in the table, record panel and batch editor.

No database migration is needed: manual order uses the existing `record.position` column. Requests without an explicit sort keep their established API order; the new UI explicitly requests `sort_by=position` for manual order.
