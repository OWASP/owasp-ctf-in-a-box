- **Fixed: the Activity tab no longer shows a row twice after an unreadable
  log entry (#873).** The admin Activity tab skips a log row it cannot read,
  but it used to page by the rows it showed, so each skipped row made the next
  page repeat the row before it, and "Load more" could stay on screen with
  everything loaded. It now pages by the rows the server read, and the
  "of N loaded" count leaves out the rows it skipped.
