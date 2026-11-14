import json,sys
d=json.load(open(sys.argv[1]))
for t,v in d.items():
  w=sum(len(m) for m in v["writes"].values())
  db=",".join(v["db_from_schema_module"]) or "-"
  print("%-28s %-24s %-12s writeMods=%3d txn=%d ops=%s" % (t, v["name"], db, w, len(v["txn_modules"]), ",".join(sorted(v["writes"]))))
