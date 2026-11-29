/**
 * verify-bootstrap.test.mjs の補助。子プロセスで流す照合の CLI の fetch を、
 * `node --import` でこの偽物へ差し替える。テストから本物の GitHub を呼ばない
 * ためで、本番のコードに差し替えの口を求めない。
 *
 * 返す内容は、VERIFY_BOOTSTRAP_FAKE_FETCH が指す JSON で決める。
 *   { "log": "<呼ばれた URL を追記するファイル>",
 *     "responses": { "<URL>": { "status": 200, "body": "<base64>" } },
 *     "throwNull": false }
 * 一覧に無い URL は 404 を返す。
 */
import { appendFileSync, readFileSync } from "node:fs";

const plan = JSON.parse(
  readFileSync(process.env.VERIFY_BOOTSTRAP_FAKE_FETCH, "utf8"),
);

globalThis.fetch = async (input) => {
  const url = String(input?.url ?? input);
  appendFileSync(plan.log, `${url}\n`);
  if (plan.throwNull) throw null;
  const response = plan.responses[url];
  if (!response) return new Response("not found", { status: 404 });
  return new Response(Buffer.from(response.body, "base64"), {
    status: response.status,
  });
};
