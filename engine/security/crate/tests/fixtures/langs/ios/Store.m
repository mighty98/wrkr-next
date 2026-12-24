#import <sqlite3.h>
#import "Store.h"

@implementation Store

- (void)deleteItemNamed:(NSString *)name {
    char *err = NULL;
    sqlite3_exec(_db, [[NSString stringWithFormat:@"DELETE FROM items WHERE name = '%@'", name] UTF8String], NULL, NULL, &err);
}

- (void)deleteItemSafe:(NSString *)name {
    sqlite3_stmt *stmt;
    sqlite3_prepare_v2(_db, "DELETE FROM items WHERE name = ?", -1, &stmt, NULL);
    sqlite3_bind_text(stmt, 1, [name UTF8String], -1, SQLITE_TRANSIENT);
    sqlite3_step(stmt);
    sqlite3_finalize(stmt);
}

@end
