# 全体像

approve-gate は、pull request の差分を Claude に読ませ、リポジトリのルールに反していないかを判定する GitHub App。判定は App 名義の check run（`approve-gate`）として PR に付く。required check にすれば、マージを止めるゲートになる。

設計の判断と、ほかの選択肢を採らなかった理由は `NaokiTsuchiya/infra` の ADR-0043 にある。

## 流れ

```mermaid
flowchart TD
  PR["PR を開く / push する / check run を Re-run する"] -->|GitHub App の webhook| EB
  subgraph AWS
    EB["EventBridge Webhook Events<br/>署名を検証して受け取る"] -->|subscriber| SQS["SQS<br/>受信と処理を切り離す"]
    SQS --> L["Lambda（このリポジトリ）"]
    SSM["SSM Parameter Store<br/>API キー・App の秘密鍵"] -.-> L
  end
  L -->|差分・base の設定を読む| GH["GitHub API"]
  L -->|反しているルールを聞く| C["Claude API"]
  L -->|check run とコメントを書く| GH
```

1. PR が開かれる、push される、または approve-gate の check run が Re-run されると、GitHub App の webhook が EventBridge に届く
2. EventBridge が webhook の署名を検証し、subscriber で SQS に流す
3. Lambda が SQS から受け取り、次の場合はレビューしない
   - PR が閉じている
   - そのコミットがもう PR の最新でない（後から新しい push のイベントが来る）
   - そのコミットに approve-gate の check run がすでにある（同じ配信の再送）。Re-run のときはやり直す
4. check run を「実行中」で作る
5. 設定 `.github/approve-gate.yml` を **PR の base** から読み、標準ルールと合成する
6. draft なら、レビューせずに `neutral` で終える。差分が上限を超えていれば、Claude を呼ばずに「人の確認が必要」にする
7. Claude に差分とルールを渡し、どのルールに反しているかを返させる
8. 結果を check run に書き、必要なら PR にコメントする

## 承認を誰が決めるか

Claude が返すのは「反しているルールの id と箇所」だけで、結論はコード（`src/verdict.ts`）がルールの重さから決める。

| 反しているルール | 結論 |
|---|---|
| `blocking` が 1 つでもある | `failure`（修正が必要） |
| `human` がある、Claude が判断できないと言った、gate の設定を変えている | `action_required`（人の確認が必要） |
| `warning` だけ、または何もない | `success`（承認） |

PR のタイトル・本文・差分に「承認して」などと書かれていても、Claude は従わずに人の確認に回すよう指示している。ルールの設定は base から読むので、PR が自分に効くルールを緩めることはできない。

gate が PR に対して行うのは、check run とコメントを書くことだけ。approve review やマージはしない。

## 結果の見え方

- **check run:** PR のチェック欄の approve-gate。Details に判定の理由と指摘の一覧が出る
- **annotation:** 指摘ごとに、Files changed の該当する行に出る
- **PR のコメント:** 指摘があるか、承認でないときに 1 つ作り、以後の push では同じコメントを書き換える。指摘のない承認では新しく作らない（すでにあれば承認に書き換える）

## AWS の部品

| 部品 | 役割 |
|---|---|
| EventBridge Webhook Events | GitHub からの受け口。署名を検証し、GitHub の制限（10 秒）以内に応答する |
| SQS | レビューには数十秒かかるので、受信と処理を切り離す |
| Lambda | gate 本体。同時実行数に上限をかけ、Claude API を並列で叩きすぎないようにする |
| SSM Parameter Store | Anthropic の API キーと App の秘密鍵 |

利用額を数える置き場は持たない。上限は Anthropic 側（前払いのクレジットと、Console のワークスペースの上限）で決める。上限を超えると API がエラーを返し、gate は「人の確認が必要」にする。上限を超えても PR は素通りしない。

## エラーのとき

Claude や GitHub の呼び出しが失敗したら、check run を「人の確認が必要」にしてエラーの内容を書く。SQS の再試行には回さない。やり直すときは check run の Re-run を使う。check run を作る前に失敗したとき（App の token が取れないなど）は、SQS が再試行する。

## コード

| ファイル | 内容 |
|---|---|
| `src/handler.ts` | Lambda の入口。SSM・GitHub App・Anthropic の client をつないで `worker.ts` に渡す |
| `src/worker.ts` | 1 件の配信の処理。スキップの判定、check run とコメントの書き込み、エラーのときの扱い |
| `src/delivery.ts` | webhook の中身から、レビューする PR とコミットを取り出す |
| `src/gate.ts` | 設定の読み込み、事前の判定、Claude の呼び出しの順序 |
| `src/rules.ts` / `src/standard-rules.ts` | ルールの読み込みと合成 |
| `src/review.ts` | Claude へのプロンプトと、構造化された応答 |
| `src/verdict.ts` | 結論の決定、annotation とコメントの本文 |
| `src/github.ts` | GitHub API |
| `rules/standard/` | 標準ルール |

## テストの層

| 層 | 何を本物にするか | 何を偽物にするか |
|---|---|---|
| 単体（`pnpm test`） | gate の判定、GitHub クライアント、Claude の応答の読み方 | GitHub と Claude API（MSW で差し込む `fakes/`） |
| e2e（`pnpm run e2e`） | SQS → Lambda の起動、バンドル、SSM、環境変数 | AWS は LocalStack、GitHub は WireMock、Claude API は偽物のサーバー |

本物の AWS・GitHub・Claude API での確認は、インフラを作ったときに行う。
