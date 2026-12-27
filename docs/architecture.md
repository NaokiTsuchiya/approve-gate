# 全体像

approve-gate は、pull request を自動で承認してよいかを、リポジトリのルールに照らして判定する GitHub App。形で決まるルールはコードで確かめ、意味を読む必要があるルールだけを Claude に判定させる。判定は App 名義の check run（`approve-gate`）として PR に付く。required check にすれば、マージを止めるゲートになる。

## 流れ

```mermaid
flowchart TD
  PR["PR を開く / push する / base を付け替える / ラベルを付ける / check run を Re-run する"] -->|GitHub App の webhook| EB
  subgraph AWS
    EB["EventBridge Webhook Events<br/>署名を検証して受け取る"] -->|subscriber| SQS["SQS<br/>受信と処理を切り離す"]
    SQS --> L["Lambda（このリポジトリ）"]
    SSM["SSM Parameter Store<br/>API キー・App の秘密鍵"] -.-> L
    AC["AppConfig<br/>kill switch の feature flag"] -.->|Lambda extension| L
    L -.->|構造化ログ| CW["CloudWatch Logs"]
  end
  L -->|差分・base の設定を読む| GH["GitHub API"]
  GA["CI（GitHub Actions）"] -->|終わると webhook<br/>結果を使うルールがあるとき| EB
  L -->|機械のチェックで決まらないときだけ| C["Claude API"]
  L -->|check run とコメントを書く| GH
```

1. PR が開かれる、push される、draft に戻される、base ブランチが付け替えられる、`approve-gate` で始まるラベルが付け外しされる、approve-gate の check run が Re-run される（「Re-run all checks」を含む）、または CI の workflow が終わると、GitHub App の webhook が EventBridge に届く
2. EventBridge が webhook の署名を検証し、subscriber で SQS に流す
3. Lambda が SQS から受け取る。配信に PR が入っていない Re-run（fork の PR）は、そのコミットを head にする open な PR を探す。次の場合は判定しない
   - PR が閉じている
   - CI の完了で、それを待っている check run も、その CI の結果を使った判定もない
   - そのコミットがもう PR の最新でない（後から新しい push のイベントが来る）
   - そのコミットの最新の approve-gate の check run が、同じ PR・同じ base ブランチについて判定を終えている（PR を開いた配信の再送など）。push・開き直し・Re-run・ラベル・draft への切り替え・base の付け替えのときはやり直す
4. check run を「実行中」で作る。前の試行が実行中のまま残した check run があれば、それを引き継ぐ
5. kill switch（AppConfig の feature flag）を読む。`stop_gate` なら Claude を呼ばずに人に委ねる（10 へ）
6. base ブランチの先端のコミットを引き、設定 `.github/approve-gate.yml` を**そのコミット**から読んで、標準ルールと合成する。PR の `base.sha` は base ブランチが進んでも追随しないので使わない
7. draft なら、判定せずに `action_required` で終える。`when` の条件に合わないルールは、ここで外す
8. `check` 付きのルールを、`src/checks/` のチェッカーで確かめる（差分が読めるか、差分の大きさ、gate の設定や CI の定義の変更、形の決まった秘密値、見えない文字、バイナリやサブモジュール、ラベル、作者や fork、head のコミットをほかの PR と共有していないかなど）
9. ここで `human` のルールに当てはまれば、Claude を呼ばずに判定する。CI の結果を使うルール（`ci-result`）があれば、CI の結果を読む。CI が終わっていなければ、gate の approve を取り下げ、check run を実行中のままにして終える（CI が終わった webhook で 3 からやり直す）。終わっていれば、その結果もチェッカーで確かめる。push では push 後と push 前のコミット、開き直しでは同じコミットに、同じ入力（指紋）の判定があれば、Claude を呼ばずにその判定を引き継ぐ。残りのルール（`check` なし）と差分を Claude に渡し、ルールの 1 つずつについて、反しているかどうかと、反している箇所を返させる
10. 両方の結果をまとめて判定する。observe モード（リポジトリの `mode`、または kill switch の `observe_all`）なら結論を `neutral` に変える
11. check run に書いて閉じる
12. PR を読み直す。判定の間に head が進んだ、base が付け替えられた、PR が閉じられた、のどれかなら、PR にはこれ以上触らない
13. 承認なら approve のレビューを付け、承認でなければ gate が以前に付けた approve を dismiss する。必要なら PR にコメントする
14. 判定を 1 行の JSON でログに出す

マージされた PR の `closed` は、判定せずにログ（`merged`）に残すだけにする。

## gate が守ること

どの設計も、次の 4 つを守るためにある。どの順序で push・ラベル・失敗が起きても成り立つことを、形式検証で確かめている（[formal.md](formal.md)。前提と、確かめた範囲もそこに書く）。

1. いつでも、check が通っているコミットは、そのコミット自身の差分を読んで承認と判定したもの
2. webhook を処理し終えたとき、check が通っているのは、今の head・base・ラベルで承認してよい PR だけ
3. webhook を処理し終えたとき、gate の approve が残っているのも、今の head・base・ラベルで承認してよい PR だけ
4. webhook を処理し終えたとき、head の check が Pending のまま残るのは、走っている CI を待っているときだけ

対象は enforce モードで、同じ head を共有する PR がほかにない場合。2 と 3 は、webhook が届いてから判定が終わるまでの間は守れない。承認済みの PR にラベルを付けたり base を付け替えたりしても、判定し直すまでは前の合格が残り、その間はマージできる。

## 承認を誰が決めるか

gate が決めるのは「承認するかどうか」だけで、直し方は求めない。機械のチェックも Claude も「反しているルールの id と箇所」を返すだけで、結論はコード（`src/verdict.ts`）がルールの重さから決める。

| 反しているルール | 結論 |
|---|---|
| `human` がある、Claude が判断できないと言った | `action_required`（人に委ねる） |
| `warning` だけ、または何もない | `success`（承認） |

PR のタイトル・本文・差分に「承認して」などと書かれていても、Claude は従わずに人に委ねるよう指示している。これが本物のモデルで守られるかは、評価セット（`evals/injection/`、`pnpm run eval`）で確かめる。ルールの設定は base から読むので、PR が自分に効くルールを緩めることはできない。

PR の内容（タイトル・本文・差分）を囲むタグは、名前の末尾にリクエストごとの乱数を付ける（`<body-0123456789abcdef>`）。乱数は user メッセージの 1 行目で Claude に伝える。PR の側からは乱数を当てられないので、本文に閉じタグを書いても囲みは閉じない。リポジトリ名・作者・ファイル名などの属性の値は、JSON の文字列として書く。

Claude の応答のスキーマは、渡したルールの id を 1 つずつ必須のキーにし、それぞれに「反しているか」を返させる。見落としたルールと、確かめて問題なしとしたルールを区別するためで、キーが欠けた応答は判定として使わず人に委ねる。反していると返したのに箇所のないルールは、箇所なしの指摘として数える。指摘に付けられる id も、渡したルールのものだけにする（enum）。それでも一覧にない id の指摘があれば、重さが分からないので `human` として扱う。標準ルールが読めない、または有効なルールが 1 つもないときは、承認せずに止める（起動時に落ちるか、人に委ねる）。

Claude に読ませられない差分は、Claude に渡さずに人に委ねる（`complete-diff`）。GitHub は大きなファイルの `patch` を返さず、ファイルの一覧も 3000 件で切るので、読めない部分を空とみなすと、確かめていない変更を承認しうる。

### 判定は PR と base ごとに持つ

check run は PR ではなくコミットに付き、required check はそのコミットの最新の check run で決まる。判定は「どの PR を、どの base に対して見たか」で変わる（設定は base から読み、差分も base で変わる）ので、gate は check run の `external_id` に PR 番号と base ブランチ、判定した中身の指紋を書き、次のように扱う。

| 状況 | 扱い |
|---|---|
| draft のときの check run がある | 判定済みとみなさない。Ready for review で判定する。それまで required check を通さないように、`neutral` ではなく `action_required` で閉じておく |
| CI の完了を待っている check run がある | 判定済みとみなさない。CI が終わった webhook で引き継いで閉じる |
| 実行中のまま残った check run がある（Lambda のタイムアウトなど） | 判定済みとみなさない。SQS の再送で引き継いで閉じる |
| base ブランチを付け替えた、PR を開き直した、前に判定したコミットへ force-push で戻った | 同じコミットを判定し直す。入力が同じなら、Claude を呼ばずに前の判定を引き継ぐ |
| 判定の間に push されて、差分の API が別のコミットの差分を返した | 判定に使わず、人に委ねる。差分の API はコミットを指定できないので、ファイルごとの `contents_url` の `ref` で確かめる |
| push されたが、判定の入力（差分・タイトル・本文・ルールなど）が push 前のコミットの判定と同じ | Claude を呼ばず、push 前のコミットの `success` / `action_required` を引き継ぐ |
| 同じコミットを head にする open な PR がほかにある | どの PR も人に委ねる（`shared-head`）。1 つの check run で 2 つの PR の判定は分けられない |

これがないと、緩い設定を置いたブランチを base にして判定を通し、同じコミットで main 向けの PR を開く（または base を付け替える）ことで、base から読む設定の保証をすり抜けられる。

### 承認を取り下げる

approve は、同じコミットの判定し直し（Re-run・ラベル・draft への切り替え）で結論が変わっても残る。ruleset が push で approve を外さない設定なら、古いコミットへの approve も残る。そのため、承認でない判定（人に委ねる・エラー・observe・draft・kill switch）のたびに、PR のレビューから gate の approve（マーカー付きの本文で、Bot が付けた `APPROVED`）を探して dismiss する。判定を書いた直後に落ちると approve が残るので、判定済みとして飛ばす配信でも、最新の check run が合格でなければ dismiss する。dismiss に失敗しても check run は `action_required` のままなので、gate の check を required にしていればマージは止まる。

### merge queue

merge queue は、queue に入った PR をまとめたコミットを作り、required check をそのコミットでもう一度求める（`merge_group` の `checks_requested`）。gate はこのコミットを判定せず、`external_id` を `merge-group` にした `success` の check run を付ける。queue に入れるのは required check を満たした PR だけなので、中身はそれぞれの PR で判定を終えている。

check run はコミットに付くので、このコミットを head にする PR を開くと、その PR の required check も通って見える。開いた配信が届けば、`external_id` が判定済みの印でないので判定し直す。配信が再送されたときに PR の判定を上書きしないよう、open な PR の head になっているコミットには付けない。

### 人の側から止める

| 手段 | 範囲 | 効果 |
|---|---|---|
| `approve-gate/human` のラベル | PR | その PR を人に委ねる（locked のルール `human-requested`）。作者以外が付けたラベルは、PR の作者や Bot が外しても効き続ける |
| `.github/approve-gate.yml` の `mode: observe` | リポジトリ | 判定を `neutral` で記録するだけにする |
| kill switch（AppConfig の feature flag） | gate 全体 | `observe_all` で全リポジトリを observe に、`stop_gate` で Claude を呼ばずにすべて人に委ねる。効くまで extension の取り直しの間隔（15 秒を勧める）かかる |
| SQS → Lambda のイベントソースマッピングを無効にする | gate 全体 | gate を動かさない。コードが壊れていても効く。check run が付かないので required なら Pending で止まる |

kill switch を SSM のパラメーターではなく AppConfig に置くのは、値の検証（フラグの型）、デプロイの履歴、アラームでのロールバックを AppConfig が持ち、gate 全体のフラグ（モデルや effort の切り替え、新しいルールの段階的な展開）を足すときの置き場にもなるから。コードからは OpenFeature の client で読み、AppConfig に依るのは自作の provider（`AppConfigAgentProvider`）だけにする。評価のコンテキストに `repository` を渡すので、multi-variant flag でリポジトリごとに切り替えられる。リポジトリごとの設定は、レビューと履歴が残る `.github/approve-gate.yml`（base から読む）に置く。

gate が PR に対して行うのは、check run とコメントを書くことと、承認のときに App として approve のレビューを付けることだけ。マージはしない。approve を required の approval として数えるかは、リポジトリの ruleset で決める。

## 結果の見え方

- **check run:** PR のチェック欄の approve-gate。Details に判定の理由と指摘の一覧が出る
- **annotation:** 指摘ごとに、Files changed の該当する行に出る
- **PR のコメント:** 指摘があるか、承認でないときに 1 つ作り、以後の push では同じコメントを書き換える。指摘のない承認では新しく作らない（すでにあれば承認に書き換える）

## AWS の部品

| 部品 | 役割 |
|---|---|
| EventBridge Webhook Events | GitHub からの受け口。署名を検証し、GitHub の制限（10 秒）以内に応答する |
| SQS | Claude の判定には数十秒かかるので、受信と処理を切り離す。同じ PR の配信は 1 件ずつ順に渡す（並行に処理すると、古い状態を見た判定が新しい判定を上書きする） |
| Lambda | gate 本体。同時実行数に上限をかけ、Claude API を並列で叩きすぎないようにする |
| 定期実行（任意） | 同じ Lambda を `{"task": "redeliver"}` で 1 時間ごとに起動し、GitHub から届かなかった webhook を再配信させる |
| SSM Parameter Store | Anthropic の API キーと App の秘密鍵 |

利用額を数える置き場は持たない。上限は Anthropic 側（前払いのクレジットと、Console のワークスペースの上限）で決める。上限を超えると API がエラーを返し、gate は「人に委ねる」にする。上限を超えても PR は素通りしない。

## ログと指標

ログは Lambda の標準出力に 1 行 1 件の JSON で出し、CloudWatch Logs に残す。利用額と同じく、集計のための置き場は持たない。

| `event` | 内容 |
|---|---|
| `verdict` | 判定 1 件。エラーで人に委ねたときも出す（`error` のログとは別に、check run を閉じた後に 1 件）。`repository`・`number`・`headSha`・`rerun`・`switch`・`mode`・`verdict`・`conclusion`・`reasons`（人に委ねた理由の種類。下の表）・`rules`（当たったルールの id）・`cleared`（Claude が確かめて、反していないと返したルールの id）・`configSha`（設定を読んだ base ブランチのコミット）・`inheritedFrom`（判定を引き継いだ元のコミット。引き継いでいなければ null。引き継いだときは `rules` と `cleared` が空になる）・`model`（応答したモデル。Claude を呼んでいなければ null）・`effort`・`version`（gate のバージョン）・`author`・`authorType`・`fork`・`costUsd`・`inputTokens`・`outputTokens`・`cacheReadTokens`・`cacheWriteTokens`（Claude の応答が返したトークン数。呼んでいなければ 0）・`durationMs`。エラーのときは、`mode` が null、`switch` は読めていなければ null、費用とトークン数は 0 になる |
| `skipped` | 判定しなかった理由（`closed`・`superseded`・`already-reviewed`・`ci-unused`） |
| `ignored` | 何もしなかった配信。`reason` は、`owner-not-allowed`（`ALLOWED_OWNERS` にない owner のリポジトリ。`owner` はその login）、`no-pull-request`（PR の入っていない Re-run で、そのコミットを head にする open な PR がない）、`merge-group-is-pull-head`（merge queue のコミットが open な PR の head でもある。`pulls` はその PR） |
| `merge-group` | merge queue のコミットに、判定せずに `success` の check run を付けた |
| `waiting` | CI の完了を待つので、check run を実行中のまま残した。`workflow` は待っている workflow |
| `stale` | 判定の間に PR が変わったので、approve・dismiss・コメントをしなかった。`reason` は `head`・`base`・`closed` |
| `retry` | 一時的な失敗なので SQS の再試行に回した。`receiveCount` はその配信の受信回数 |
| `deferred` | 締め切りまでの時間が足りないので、処理せずに SQS に返したレコード |
| `merged` | マージされた PR。`revertOf` は、GitHub の Revert ボタンが本文に書く `Reverts owner/repo#N` から読んだ、戻した PR の番号 |
| `dismissed` | 取り下げた approve の id |
| `redelivered` | 定期実行の結果。`seen` は読んだ webhook の配信の数、`redelivered` は再配信させた配信の id、`failed` は再配信の要求に失敗した配信の id |
| `redeliver-error` | 再配信の要求の失敗。`delivery` はその配信の id |
| `secret-reloaded` | GitHub か Claude API が 401 を返したので SSM の秘密値を読み直し、値が変わっていたのでやり直した。`parameter` はそのパラメーター名 |
| `error`・`approve-error`・`dismiss-error`・`comment-error`・`recheck-error`・`delivery-error` | 失敗 |

`reasons` は、承認のときは空で、人に委ねたときは次の種類が入る。

| `reasons` | 人に委ねた理由 |
|---|---|
| `rule` | 重さが `human` のルールに当たった（機械のチェックか Claude） |
| `model` | Claude が判断できないと返した、または Claude の応答を判定として読めなかった |
| `no-rules` | 有効なルールが 1 つもない |
| `draft` | draft なので判定していない |
| `inherited` | 前のコミットの「人に委ねる」を引き継いだ |
| `kill-switch` | kill switch で止めている |
| `error` | 判定の途中でエラーになった |

CloudWatch Logs Insights で数える例:

```
# リポジトリごとの判定の数と費用
filter event = "verdict"
| stats count(*) as n, sum(costUsd) as usd by repository, mode, verdict

# 人に委ねた理由の種類（エラーを含む）
filter event = "verdict" and verdict = "needs_human"
| stats count(*) by repository, reasons.0

# 人に委ねた理由になったルール
filter event = "verdict" and verdict = "needs_human"
| stats count(*) by repository, rules.0

# モデルごとのトークン数
filter event = "verdict" and ispresent(model)
| stats sum(inputTokens) as input, sum(outputTokens) as output, sum(cacheReadTokens) as cacheRead by model, effort

# 戻された PR（承認していたかは verdict のログと repository・number で突き合わせる）
filter event = "merged" and revertOf > 0
| fields repository, revertOf, number as revertPr
```

承認した PR がどれだけ戻されたか（revert 率）は、`merged` の `revertOf` と、その PR の最後の `verdict` を突き合わせて数える。

## エラーのとき

check run を作った後の失敗は、待てば直る見込みがあるかどうかで扱いを分ける。

| 失敗 | 例 | 扱い |
|---|---|---|
| 待てば直る見込みがある | GitHub の 5xx・429・レート制限の 403・接続の失敗・タイムアウト、Claude API の 408・409・429・5xx（529 を含む）・接続の失敗 | check run を実行中のまま残し、SQS の再試行に回す。次の配信が check run を引き継いで判定し直す。3 回目の受信（SQS の `ApproximateReceiveCount`）でも失敗したら、人に委ねて閉じる |
| 待っても直らない | クレジット切れ、認証の失敗、設定の誤り、判定の締め切り切れ | check run を「人に委ねる」にしてエラーの内容を書く。やり直すときは check run の Re-run を使う |

秘密値（App の秘密鍵と Anthropic の API キー）は、Lambda の実行環境が生きている間、SSM から読んだ値を持ち続ける。そのままだと、鍵を入れ替えた後も古い値で 401 を受け続けるので、installation token の発行か Claude API が 401 を返したら、SSM を読み直す。値が変わっていれば新しい値で 1 回だけやり直し、変わっていなければ 401 を上の「待っても直らない」失敗として扱う。

check run を作る前の失敗（App の token が取れないなど）は、種類を問わず SQS が再試行する。check run を閉じる呼び出しまで失敗したときも SQS が再試行し、実行中のまま残った check run を引き継いで判定し直す。

### 締め切り

Lambda の残り時間から 30 秒を引いた時刻を、その起動の締め切りにする。Claude の判定が締め切りまでに終わらなければ打ち切り、残した 30 秒で check run を「人に委ねる」で閉じる。打ち切った判定は再試行しない（同じ時間と費用をかけて、また打ち切る見込みが高い）。GitHub への呼び出しは 1 回 10 秒で打ち切り、一時的な失敗として扱う。

1 回の起動に複数のレコードがあるとき、締め切りまで 1 分を切っていたら、残りのレコードは処理せずに SQS に返す。

### 判定の最中に PR が変わったとき

Claude の応答を待つ間に push されると、古いコミットのジョブが、新しいコミットへの approve を dismiss したり、古い結果でコメントを上書きしたりしうる。そこで、check run を閉じた後、approve・dismiss・コメントの前に PR を読み直す。head が進んだ、base が付け替えられた、PR が閉じられた、のどれかなら PR には触らない（変わった後の状態は、その webhook のジョブが判定する）。読み直しに失敗したときも触らない。check run は古いコミットに付くので、閉じても新しいコミットの required check には影響しない。ただし、あとで force-push で古いコミットに戻ると、その check run がまた効く。そのため、別のコミットの差分での判定は書き込まず（差分のコミットを確かめる）、戻ってきたコミットは判定し直す。

## コード

| ファイル | 内容 |
|---|---|
| `src/handler.ts` | Lambda の入口。SSM・GitHub App・Anthropic の client をつないで `worker.ts` に渡す。定期実行のイベントは `redeliver.ts` に渡す |
| `src/worker.ts` | 1 件の配信の処理。スキップの判定、check run とコメントの書き込み、エラーのときの扱い（再試行に回すか、人に委ねるか） |
| `src/errors.ts` | 待てば直る見込みのある失敗（`TransientError`） |
| `src/secrets.ts` | SSM の秘密値の持ち方。401 のときの読み直し |
| `src/redeliver.ts` | 届かなかった webhook の配信を探して、GitHub に再配信させる |
| `src/flags.ts` | kill switch の feature flag。AppConfig Agent を読む OpenFeature の provider と、それを使う判定 |
| `src/delivery.ts` | webhook の中身から、判定する PR とコミット、またはマージされた PR を取り出す。判定済みかどうかの照合 |
| `src/gate.ts` | 設定の読み込み、機械のチェック、Claude の呼び出しの順序 |
| `src/checks/` | 機械のチェッカー（1 ファイル 1 チェッカー、`index.ts` に登録） |
| `evals/injection/` / `evals/rules/` / `scripts/eval/` | プロンプトインジェクションの評価セット、ルールそのものの評価セット（当たるべき例と承認すべき例）、本物の Claude API で回す `pnpm run eval` |
| `src/rules.ts` / `src/standard-rules.ts` | ルールの読み込みと合成 |
| `src/when.ts` | ルールの適用条件（`when`）の検証と判定 |
| `src/review.ts` | Claude へのプロンプトと、構造化された応答 |
| `src/verdict.ts` | 結論の決定、annotation とコメントの本文、判定の記録 |
| `src/version.ts` | ビルドが zip に入れる `version` ファイルの読み込み |
| `src/github.ts` | GitHub API |
| `formal/` | TLA+ の仕様と、実装との照合 |
| `rules/standard/` | 標準ルール |

## テストの層

| 層 | 何を本物にするか | 何を偽物にするか |
|---|---|---|
| 単体（`pnpm test`） | gate の判定、GitHub クライアント、Claude の応答の読み方 | GitHub と Claude API（MSW で差し込む `fakes/`） |
| 形式検証（`pnpm run formal`） | 配信から check run と approve を書くまでの順序。仕様（TLA+）の全状態と、実装の記録との照合（[formal.md](formal.md)） | ルールと Claude の判定（承認してよいかの真偽値にする）、GitHub |
| e2e（`pnpm run e2e`） | SQS → Lambda の起動、バンドル、SSM、環境変数 | AWS は MiniStack、GitHub は WireMock、Claude API は偽物のサーバー |

本物の AWS・GitHub・Claude API での確認は、インフラを作ったときに行う。
