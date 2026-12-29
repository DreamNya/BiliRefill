import { HistoryError } from "../shared/protocol";

// 观看历史和删除标记共用同一个对象仓库。
export const historyDatabaseName = "bilirefill-history";
export const transaction = createDatabase(historyDatabaseName, "records", ["bvid", "p"]);

export function createDatabase(
    name: string,
    storeName: string,
    keyPath?: string | string[],
    init?: (store: IDBObjectStore) => void
) {
    let connection: Promise<IDBDatabase> | undefined;

    function openDatabase(): Promise<IDBDatabase> {
        if (connection) {
            return connection;
        }
        const pending = new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name, 1);
            let blocked = false;
            request.onupgradeneeded = (event) => {
                if (event.oldVersion === 0) {
                    const store = request.result.createObjectStore(storeName, keyPath ? { keyPath } : undefined);
                    init?.(store);
                }
            };
            request.onblocked = () => {
                blocked = true;
                reject(new HistoryError("STORAGE_BLOCKED", "数据库升级被阻塞，请关闭旧版扩展页面后重试"));
            };
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                // blocked 后请求仍可能成功，不能让已放弃的连接阻塞下一次升级。
                if (blocked) {
                    db.close();
                    return;
                }
                db.onclose = () => forget(pending);
                db.onversionchange = () => {
                    db.close();
                    forget(pending);
                };
                resolve(db);
            };
        });
        connection = pending;
        pending.catch(() => forget(pending));
        return pending;
    }

    function forget(pending: Promise<IDBDatabase>) {
        if (connection === pending) {
            connection = undefined;
        }
    }

    // 回调只等待本事务的 IDB 请求。即使 put 已成功，也要等 complete 后才能通知调用方。
    return async function runTransaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
        const db = await openDatabase();
        const tx = db.transaction(storeName, mode);
        const committed = new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? new HistoryError("STORAGE_UNAVAILABLE", "数据库事务已中止"));
        });
        try {
            const result = await work(tx.objectStore(storeName));
            await committed;
            return result;
        } catch (error) {
            try {
                tx.abort();
            } catch {
                /* 事务可能已由 IndexedDB 中止。 */
            }
            await committed.catch(() => undefined);
            throw error;
        }
    };
}

export function resultOf<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}
