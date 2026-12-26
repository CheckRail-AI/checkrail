// Preloaded by the `test` script. Fails a test file that something (server, socket, timer) keeps
// alive, instead of waiting forever. Not --test-force-exit: that exits as soon as the suites
// registered so far finish, so suites declared after a top-level await were silently dropped.
// ponytail: fixed 60s for the whole file; raise it if a file's tests ever legitimately take longer.
if (process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    console.error('Test file still running after 60s. Open handles:', process.getActiveResourcesInfo())
    process.exit(1)
  }, 60_000).unref()
}
