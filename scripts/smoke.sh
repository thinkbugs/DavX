#!/bin/bash
set -u
cd /mnt/work/davx
B=http://127.0.0.1:8787
jq_get() { python3 -c "import json,sys;d=json.load(sys.stdin);print(d.get('$1',''))"; }

S=$(curl -s -X POST $B/api/connect -H 'Content-Type: application/json' \
  -d '{"baseUrl":"http://127.0.0.1:9999/","username":"demo","password":"demo"}' | jq_get session)
echo "SESSION=$S"

echo "--- 1. list /docs (numeric dir name must stay a string)"
curl -s "$B/api/list?path=/docs" -H "x-dav-session: $S"

echo
echo "--- 2. mkdir"
curl -s -X POST $B/api/mkdir -H "x-dav-session: $S" -H 'Content-Type: application/json' \
  -d '{"path":"/","name":"新建目录"}'

echo
echo "--- 3. upload UTF-8 name"
printf 'uploaded content 12345\n' > /tmp/up.txt
curl -s -X PUT "$B/api/upload?dir=/docs&name=%E6%B5%8B%E8%AF%95.txt" \
  -H "x-dav-session: $S" --data-binary @/tmp/up.txt

echo
echo "--- 4. server-side copy (bytes never touch the browser)"
curl -s -X POST $B/api/copy -H 'Content-Type: application/json' \
  -d "{\"fromSession\":\"$S\",\"fromPath\":\"/docs/测试.txt\",\"toSession\":\"$S\",\"toPath\":\"/docs/copied.txt\"}"

echo
echo "--- 5. download round-trip"
curl -s "$B/api/download?path=/docs/copied.txt" -H "x-dav-session: $S"

echo "--- 6. MOVE"
curl -s -X POST $B/api/move -H "x-dav-session: $S" -H 'Content-Type: application/json' \
  -d '{"from":"/docs/copied.txt","to":"/moved.txt"}'

echo
echo "--- 7. root listing"
curl -s "$B/api/list?path=/" -H "x-dav-session: $S" | python3 -m json.tool

echo "--- 8. bad credentials must 401, not 500"
curl -s -o /dev/null -w "connect-status=%{http_code}\n" -X POST $B/api/connect \
  -H 'Content-Type: application/json' -d '{"baseUrl":"http://127.0.0.1:9999/","username":"demo","password":"wrong"}'

echo "--- 9. missing dir must 404"
curl -s -o /dev/null -w "missing-dir-status=%{http_code}\n" "$B/api/list?path=/nope" -H "x-dav-session: $S"

echo "--- 10. no session must 401"
curl -s -o /dev/null -w "no-session-status=%{http_code}\n" "$B/api/list?path=/"

echo "--- 11. delete"
curl -s -X POST $B/api/delete -H "x-dav-session: $S" -H 'Content-Type: application/json' \
  -d '{"paths":["/moved.txt","/新建目录"]}'
echo
echo "--- 12. final tree"
find /mnt/work/davx/.mock-root -maxdepth 2 | sort
