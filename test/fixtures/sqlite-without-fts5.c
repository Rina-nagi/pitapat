#include <sqlite3ext.h>
#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)error;
  return api->create_module(db, "fts5", 0, 0);
}
