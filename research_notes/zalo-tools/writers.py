"""Index DAL writes per table across split webpack modules.
usage: python3 -I writers.py <modules_dir> <out.json>
"""
import json, os, re, sys
from collections import defaultdict

mod_dir, out = sys.argv[1], sys.argv[2]
WRITE_OPS = r'(insert|insertMulti|upsert|upsertMulti|update|updateMulti|delete|deleteMulti|clear|put|putMulti|replace|bulkPut)'
tbl_re = re.compile(r'tableName:"([A-Za-z0-9_-]+)",name:"([A-Za-z0-9]+)"')
# DB handle names (registry +ExH) and repository-style handles such as this.SyncDb
dbname_re = re.compile(r'name:"(Core|MsgInfo|Qos|Reaction|Search|Storage|Res|SecureLocalstorage|ZLog|Media|E2ee|Sync|Trust|Profile|Preferences)",session:')

name_to_table = {}
table_db = {}
writes = defaultdict(lambda: defaultdict(set))  # Name -> op -> modules
txn = defaultdict(set)  # Name -> modules that open a transaction on it

for fn in sorted(os.listdir(mod_dir)):
    if not fn.endswith('.js'):
        continue
    src = open(os.path.join(mod_dir, fn), encoding='utf8', errors='replace').read()
    mod = fn[:-3]
    pairs = tbl_re.findall(src)
    for t, n in pairs:
        name_to_table[n] = t
    m = dbname_re.search(src)
    if m and pairs:
        for t, _ in pairs:
            table_db.setdefault(t, set()).add(m.group(1))
    for n, op in re.findall(r'\.([A-Z][A-Za-z0-9]+)\.' + WRITE_OPS + r'\(', src):
        writes[n][op].add(mod)
    for lst in re.findall(r'runTransactionV2\(\[([^\]]*)\]', src):
        for n in re.findall(r'\.([A-Z][A-Za-z0-9]+)\b', lst):
            txn[n].add(mod)

res = {}
for n, t in sorted(name_to_table.items()):
    res[t] = {
        'name': n,
        'db_from_schema_module': sorted(table_db.get(t, [])),
        'writes': {op: sorted(ms) for op, ms in writes.get(n, {}).items()},
        'txn_modules': sorted(txn.get(n, [])),
    }
json.dump(res, open(out, 'w'), indent=1)
print(len(res), 'tables;', sum(1 for v in res.values() if v['writes'] or v['txn_modules']), 'with writers')
