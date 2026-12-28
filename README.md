# approve-gate

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/NaokiTsuchiya/approve-gate/badge)](https://scorecard.dev/viewer/?uri=github.com/NaokiTsuchiya/approve-gate)

pull request を自動で承認してよいかを、ルールに照らして判定する GitHub App。形で決まるルールはコードで、意味を読む必要があるルールは Claude で確かめ、App 名義の check run（`approve-gate`）で結果を返す。全体像は [docs/architecture.md](docs/architecture.md)。

## 役割

「この PR は、人が見なくてもマージしてよいか」だけを決める。ルールは「人に委ねる理由になるリスク」の一覧で、どれにも当てはまらなければ低リスクとして App が approve する。コードの良し悪しの指摘や修正の提案はしない（レビューエージェントの役目で、gate には持たせない）。

ふだんは CI の完了を待たない。gate は「人が見なくてよいか」、CI は「壊れていないか」を見るので、両方を required にしてマージの条件にする。Terraform の plan のように、人が見るべきかが CI の結果で決まるリポジトリでは、`ci-result` のルールを足すと CI の完了を待って判定する（[CI の結果を使う](#ci-の結果を使う)）。approve は commit に付くので、push すれば ruleset の「push で approve を外す」設定で外れる。その設定がなくても、承認でない判定（人に委ねる・エラー・observe・draft・kill switch）になると、gate は自分の付けた approve を dismiss する。

## 判定

| 判定 | check run の結論 | 条件 |
|---|---|---|
| 承認 | `success`（App が approve のレビューを付ける） | 当てはまるルールがない、または `warning` のルールだけ |
| 人に委ねる | `action_required` | `human` のルールに当てはまる、Claude が判断できない、gate がエラーで止まった（API のクレジット切れを含む） |
| — | `action_required`（タイトルが `draft は判定しない`） | draft（Ready for review で判定する）。`neutral` にすると、Ready for review から判定が始まるまでの間、判定していないのに required check が通る |
| observe の記録 | `neutral`（タイトルが `observe: 承認` / `observe: 人に委ねる`） | `mode: observe` のリポジトリ、または kill switch の `observe_all`。判定は記録するが approve もコメントもしない |

`neutral` は required check を通る。observe モードは、gate を required にする前の試運転に使う（承認のために人の approve が要る設定なら、observe の間は人がレビューする）。

gate は承認するかどうかを決めるだけで、直し方は求めない。ルールの重さはルールの定義で決まり、Claude が返すのは「どのルールに反しているか」だけ。Claude の応答は、渡したルールの 1 つずつについて「反しているか」を必ず返す形で受け取る。ルールが 1 つでも欠けた応答や、渡していない id を返した応答は判定として使わず、人に委ねる。反していると返したのに箇所を挙げなかったルールも、反しているものとして扱う。

check run の本文の末尾と approve のレビューには、判定の記録を書く。判定したコミット、base ブランチと設定を読んだコミット、機械のチェックと Claude が見たルールの id、応答したモデルと effort、gate のバージョン。

判定は webhook が届いてから始まる。承認済みの PR に `approve-gate/human` のラベルを付けても、判定し直すまでは前の合格でマージできる。すぐに止めたいときは、auto-merge を切るか draft に戻す。gate が守ることと守れないことは [docs/architecture.md](docs/architecture.md#gate-が守ること)。

## ルール

標準ルールは `rules/<セット名>/*.md`（front matter に `id` / `title` / `severity` / `locked`、機械で確かめるルールは `check` / `with`）。

ルールは 2 種類ある。

- **機械のチェック**（`check` あり）: `src/checks/` のチェッカーがコードで判定する。Claude には渡さない
- **Claude の判定**（`check` なし）: 本文をプロンプトに入れ、Claude が差分を読んで判定する

```markdown
---
id: known-secret-formats
severity: human
locked: true
check: added-pattern
with:
  patterns: ["-----BEGIN [A-Z ]*PRIVATE KEY-----"]
---
説明（check run とドキュメントのため）
```

| チェッカー | `with` | 反している条件 |
|---|---|---|
| `changed-paths` | `paths`（glob の配列）、`except`（対象から外す glob の配列）、`message`。`paths` か `except` のどちらかは要る | `paths` に合い、`except` に合わないファイルを変えている（リネーム元も見る）。`paths` を省くとすべてのファイルが対象になるので、`except` だけを書くと「一覧の外を変えたら当たる」ルールになる。glob の `*` と `**` は `.` で始まる名前に合わないので、すべてのファイルを指すときは `paths: ["**"]` ではなく `paths` を省く |
| `added-pattern` | `patterns`（正規表現の配列）、`paths`（絞り込み）、`message` | 追加した行が正規表現に合う。行ごとに annotation を付ける |
| `max-changed-lines` | `max` | 追加と削除の行数の合計が `max` を超える |
| `complete-diff` | なし | GitHub が差分の本文（`patch`）を返さなかったファイルがある（行数が 0 のバイナリなどは除く）、または変更したファイルが一覧の上限（3000 件）を超えた |
| `unreadable-change` | `allow`（対象から外す glob の配列、省略可） | 差分に中身が出ない変更がある。バイナリの追加や差し替え、モードだけの変更（`patch` がなく行数が 0。リネームだけ・削除・空のファイルの追加は除く）、サブモジュールの指すコミットの変更 |
| `labels` | `names`（ラベル名の配列）、`sticky`（`true` にすると、作者以外が付けたラベルを作者や Bot が外しても、付いているものとして扱う。既定は `false`）、`message` | PR に一覧のラベルが付いている |
| `shared-head` | なし | 同じコミットを head にする open な PR がほかにある |
| `author` | `logins`（作者の login、大文字小文字を区別しない）、`types`（`User` / `Bot` / `Organization`）、`fork`（`true`）、`branches`（head のブランチの glob）、`message` | どれか 1 つの条件に合う。1 つ以上を指定する |

| `ci-result` | `workflow`（workflow のパス。`.github/workflows/ci.yml` など）、`jobs`（job 名の glob の配列）、`title`（結果を入れた annotation のタイトル） | CI の job が出した結果に差分がある、リスクが `LOW` でない、または結果を 1 つに決められない（下の「CI の結果を使う」） |

標準ルールのうち、人に委ねる条件を機械で決めるもの:

- `complete-diff`（locked）: 読めない差分は確かめようがないので人に委ねる
- `human-requested`（locked）: `approve-gate/human` のラベルが付いている。作者やレビュアーが人のレビューを頼むのに使う。作者以外が付けたラベルは、PR の作者や Bot が外しても効き続ける（PR のラベルの履歴を読む）。取り消せるのは作者以外の人で、ラベルが残っていれば外し、すでに外されていれば付けてから外す。作者が自分で付けたラベルは作者が外せる
- `shared-head`（locked）: 同じコミットを head にする open な PR がほかにある。check run は PR ではなくコミットに付くので、片方の判定がもう片方の required check も満たしてしまう。どの PR も人に委ね、片方を閉じてから Re-run する
- `fork-pr`: fork からの PR。`disable` で外せる
- `ci-definition-change`: `.github/workflows/**`・`.github/actions/**`・`CODEOWNERS` を変えている。秘密値と権限を持って動く場所なので、Claude の判定だけに頼らない。`disable` で外せる
- `unreadable-change`: バイナリやサブモジュールのように、差分に中身が出ない変更がある。`override` の `with.allow` で、バイナリを置く場所を外せる
- `invisible-characters`: 双方向の制御文字やゼロ幅の文字を追加している。人が見る差分と、コンパイラや Claude が読む中身が食い違う。絵文字をつなぐ U+200D と行頭の BOM は除く
- `diff-size`・`gate-config-change`・`known-secret-formats`

`approve-gate` で始まるラベルを付けたり外したりすると、同じコミットを判定し直す（ほかのラベルでは判定しない）。リポジトリで `labels` のルールを足すときも、ラベル名を `approve-gate` で始めると付け外しで判定し直す。

機械のチェックで `human` のルールに当てはまれば、Claude は呼ばない（結論が承認でないと決まっているので、費用をかけない）。Claude の判定のルールが 1 つもない場合も呼ばない。

### CI の結果を使う

```yaml
rules:
  - id: terraform-plan
    title: インフラを変える PR は人が見る
    severity: human
    when:
      paths: ["terraform/**"]
    check: ci-result
    with:
      workflow: .github/workflows/ci.yml
      jobs: ["plan-*"]
      title: plan-result
```

結果は、`jobs` に合う job が annotation として出す。1 つの job につき 1 件で、中身は次の JSON にする。gate はクラウドの権限を持たず、plan も実行しない。

```
::notice title=plan-result::{"version":1,"hasChanges":true,"risk":"HIGH","reasons":["削除: aws_sns_topic.a"]}
```

| job の結果 | 判定 |
|---|---|
| `hasChanges` が `false` で `risk` が `LOW` | このルールには当てはまらない（ほかのルールで決める） |
| `hasChanges` が `true`、または `risk` が `HIGH` | 当てはまる。`reasons` を理由に書く（10 件まで） |
| 成功していない、annotation がない・読めない・2 件以上ある | 当てはまる |
| skip された | その job は見ない。`jobs` に合う job がどれも結果を出していなければ、当てはまる |

- ほかの機械のチェックで人に委ねると決まれば、CI は待たない。決まらなければ、gate が付けた approve を取り下げ、check run を実行中のままにして待つ。Claude を呼ぶのは CI の結果を見た後にする
- 読むのは、`workflow` が `pull_request` で動いた run のうち、そのコミットの最新のもの。CI を走らせ直すと、終わったときに判定し直す（結果が同じなら、Claude を呼ばずに前の判定を引き継ぐ）。走り直している間は、前の判定が残る
- その workflow が起動しない PR では、check run が実行中のまま残る。`when` で、workflow が必ず動く PR に絞る
- fork の PR では、CI が終わった通知から PR を特定できないので、待たずに当てはまるとみなす
- 複数の job のうち 1 つが抜けたことは、glob だけでは分からない。必ず動くはずの job は、job ごとに `when` を付けたルールに分ける
- 結果は PR 側の job が作るので、意図して偽造する PR は、このルールだけでは止められない。結果の作り方を変える PR（workflow は `ci-definition-change` が見る。workflow が呼ぶスクリプトや設定は、リポジトリごとに `changed-paths` のルールを足す）を人に委ねて防ぐ
- base を付け替えても CI が走り直さない設定だと、前の base に対する結果を読む

チェッカーを足すときは、`src/checks/` に `defineChecker({ name, params, run })` のファイルを作り、`src/checks/index.ts` の一覧に足す。`params` は zod のスキーマで、ルールの `with` を読み込みの時点で検証する（標準ルールが不正なら起動時に落ち、リポジトリのルールが不正なら警告を出してそのルールを外す）。`run` は渡された差分・PR の情報・CI の結果だけから結果を返す純粋関数にする。

各リポジトリは `.github/approve-gate.yml` で上書きする。gate はこのファイルを **base ブランチの先端**（判定する時点のコミット）から読むので、PR が自分に効くルールを変えることはできない。base ブランチでルールを変えると、前から開いている PR にも次の判定から効く（すぐに判定し直すには、check run の Re-run か `approve-gate` で始まるラベルの付け外しを使う）。このファイルを変える PR は必ず人に委ねる（`gate-config-change`）。

```yaml
extends: standard
mode: observe        # 省略すると enforce。observe は承認せずに判定だけを記録する
disable:
  - tests-for-logic
override:
  description-matches-diff:
    severity: warning
  diff-size:
    with:
      max: 3000
rules:
  - id: adr-for-design-change
    title: 設計の変更には ADR がある
    severity: human
    description: |
      CI の構成、認証の方式、root の分け方を変える PR には、docs/adr/ の追加か更新がある。
  - id: migrations
    title: マイグレーションは人が見る
    severity: human
    check: changed-paths
    with:
      paths: ["db/migrations/**"]
  - id: agent-prs
    title: エージェントの PR は人が見る
    severity: human
    check: author
    with:
      branches: ["claude/**"]
      logins: ["devin-ai-integration[bot]", "copilot-swe-agent[bot]"]
  - id: renovate-scope
    title: Renovate の PR は依存の定義だけを変える
    severity: human
    when:
      logins: ["renovate[bot]"]
    check: changed-paths
    with:
      except: ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".mise.toml"]
```

ルールに `when` を書くと、条件に合う PR だけにそのルールを適用する。機械のチェックのルールにも Claude の判定のルールにも書ける。合わない PR では、そのルールは確かめず、check run の判定の記録に「見なかったルール」として残す。

| `when` のキー | 条件 |
|---|---|
| `logins` | 作者の login が一覧のどれか（大文字小文字を区別しない） |
| `types` | 作者の種類が一覧のどれか（`User` / `Bot` / `Organization`） |
| `branches` | head のブランチが glob のどれかに合う |
| `paths` | 変えたファイル（リネーム元を含む）のどれかが glob のどれかに合う |

書いたキーのすべてに合うときだけ適用する（`author` チェッカーの「どれか 1 つ」とは逆）。`when` が不正なときは、警告を出して条件なしで適用する（ルールが黙って消えないようにするため）。head のブランチ名は PR の作者が決められるので、`branches` で人に委ねるルールを絞ると、作者はブランチ名を変えてそのルールを外せる。標準ルールの `when` は `override` では変えられない。

`override` では `severity` と、機械のチェックの `with`（指定したキーだけ上書き）を変えられる。`locked: true` の標準ルールは `disable` も `override` もできない（無視して check run に警告を出す）。標準ルールと同じ `id` のルールは足せない。

## 実行環境

EventBridge の Webhook Events → subscriber → SQS → この Lambda（`pnpm run build` が作る `dist/function.zip`、ハンドラーは `handler.handler`、ランタイムは `nodejs26.x`）。

このリポジトリはリリースだけを作る。Actions の `release` workflow を main で手で起動し、Environment `release` の承認を経ると、`function.zip` をビルドし、build provenance の attestation を付けて、その main のコミットにタグを打ち GitHub Release に置く。ライブラリではないのでバージョンは semver にせず、`v<UTC の日付>.<workflow の実行番号>`（例: `v2026.12.09.7`）にする。実行番号は増える一方なので、同じ日に何度出しても重ならず、並べた順が出した順になる。デプロイ（Lambda の定義・実行ロール・AppConfig など）はこのリポジトリの外で持ち、リリースの `function.zip` を `gh attestation verify function.zip --repo NaokiTsuchiya/approve-gate` で確かめてから使う。

ビルドは zip に `version` ファイルを入れる（`release` workflow ではリリースのタグ、手元のビルドでは `dev`）。gate はこれを読み、判定の記録とログに書く。

| 環境変数 | 内容 |
|---|---|
| `GITHUB_APP_ID` | App の ID |
| `GITHUB_APP_KMS_KEY_ID` | App の秘密鍵を取り込んだ KMS の鍵（ID・ARN・alias のどれか）。JWT の署名を KMS に頼む |
| `ANTHROPIC_FEDERATION_RULE_ID` | Workload Identity Federation のルールの ID（`fdrl_...`）。STS が発行するトークンを短命なアクセストークンに交換する |
| `ANTHROPIC_ORGANIZATION_ID` | Anthropic の organization の ID |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` / `ANTHROPIC_WORKSPACE_ID` | トークンの交換に付ける service account（`svac_...`）と workspace（`wrkspc_...`）の ID（どちらも省略できる） |
| `REVIEW_EFFORT` | `low` / `medium` / `high`（既定 `medium`） |
| `ALLOWED_OWNERS` | 判定するリポジトリの owner（ユーザーか Organization の login）をカンマ区切りで書く。大文字小文字は区別しない。省略すると、App を入れたすべてのリポジトリを判定する |
| `RULES_DIR` | 標準ルールの置き場（既定は作業ディレクトリの `rules`） |
| `GITHUB_API_URL` | GitHub API の URL（既定 `https://api.github.com`。e2e で偽物に向ける） |
| `ANTHROPIC_BASE_URL` | Anthropic API の URL（既定 `https://api.anthropic.com`。トークンの交換もここに送るので、`https` だけを受け付ける。e2e で偽物に向ける） |
| `APPCONFIG_APPLICATION` / `APPCONFIG_ENVIRONMENT` / `APPCONFIG_PROFILE` | kill switch の feature flag を置く AppConfig のアプリケーション・環境・構成プロファイル（3 つそろえる。省略すると kill switch なし） |
| `APPCONFIG_AGENT_URL` | AppConfig Agent の URL（既定 `http://localhost:2772`、Lambda extension の既定のポート） |

環境変数は起動時に検証し、不正なら Lambda の初期化で落ちる。標準ルール（`RULES_DIR` の `standard`）が無い、空、または locked のルールを 1 つも持たないときも、初期化で落ちる（ルールなしですべての PR を承認しないため）。判定のときに有効なルールが 1 つもなければ、人に委ねる。

### 認証情報

gate は長く使える秘密値を持たない。API キーや秘密鍵を環境変数やパラメーターストアに置く方法は用意していない。

| | 環境変数 | 実行ロールに要る権限 |
|---|---|---|
| GitHub App: KMS で署名する | `GITHUB_APP_KMS_KEY_ID` | その鍵への `kms:Sign` |
| Claude API: Workload Identity Federation | `ANTHROPIC_FEDERATION_RULE_ID`・`ANTHROPIC_ORGANIZATION_ID` | `sts:GetWebIdentityToken` |

**KMS で署名する。** GitHub App の認証は、App の秘密鍵で署名した JWT しか受け付けない。そこで秘密鍵を KMS に取り込み、gate は JWT の中身を組み立てて署名だけを KMS に頼む。鍵は KMS から取り出せない。installation token は期限まで使い回すので、署名を頼むのは token を取り直すときだけになる。

- KMS の鍵: 用途は署名と検証（`SIGN_VERIFY`）、種類は `RSA_2048`、鍵素材は外部から取り込む（`EXTERNAL`）。GitHub で生成した秘密鍵（PEM）を取り込み、手元のファイルは消す
- gate が呼ぶのは `Sign` だけで、`SigningAlgorithm` は `RSASSA_PKCS1_V1_5_SHA_256`、`MessageType` は `RAW`。実行ロールの権限は条件キー `kms:SigningAlgorithm` と `kms:MessageType` でこの値に絞れる
- 鍵を替えるときは、GitHub で新しい鍵を生成して別の KMS の鍵に取り込み、`GITHUB_APP_KMS_KEY_ID` を切り替えてから、古い鍵を GitHub で消す（App は鍵を複数持てる）

**Workload Identity Federation。** gate は STS の `GetWebIdentityToken` で、実行ロールであることを示す署名付きのトークン（5 分有効）を受け取り、Anthropic の `POST /v1/oauth/token` で短命なアクセストークンに交換する。アクセストークンは期限が近づくと取り直す。

- AWS アカウントで outbound web identity federation を有効にする（無効だと `GetWebIdentityToken` がエラーになる）
- gate が頼むトークンは、audience が `https://api.anthropic.com`、署名は `RS256`、有効期間は 300 秒。実行ロールの権限は条件キー `sts:IdentityTokenAudience` と `sts:DurationSeconds` でこの値に絞れる
- Claude Console で、issuer（その AWS アカウントの STS の issuer URL）、service account、ルールを作る。ルールは、subject を実行ロールの ARN に、audience を `https://api.anthropic.com` に絞る

STS の呼び出しかトークンの交換に失敗したときは、その PR を人に委ねる。KMS が署名できないときは GitHub に何も書けないので、配信を失敗として返し、SQS の再試行に任せる。

Lambda と SQS は次の設定を前提にする。

| 設定 | 値 | 理由 |
|---|---|---|
| Lambda のタイムアウト | 5 分を勧める（2 分以上） | 残り時間から 30 秒を引いた時刻を判定の締め切りにする。Claude の判定が締め切りを過ぎたら打ち切り、残した 30 秒で check run を「人に委ねる」で閉じる |
| イベントソースマッピングのバッチサイズ | 1 を勧める | 2 件以上だと、締め切りまで 1 分を切った時点で残りのレコードを処理せずに SQS へ返す |
| イベントソースマッピングの `FunctionResponseTypes` | `ReportBatchItemFailures` | 失敗したレコードだけを SQS に返す |
| SQS の `maxReceiveCount`（DLQ へ送るまでの受信回数） | 5 を勧める（3 以上） | 一時的な失敗は 3 回目の受信で諦めて、人に委ねて check run を閉じる。3 より小さいと、閉じる前に DLQ へ行き、check run が実行中のまま残る |
| SQS の可視性タイムアウト | Lambda のタイムアウトの 6 倍 | 再試行までの待ち時間になる |
| 同じ PR の配信の処理 | 直列（FIFO キューで、同じ PR の配信を同じメッセージグループにするか、全体を 1 つのグループにする。fork の PR の Re-run は配信に PR の番号が入らないので、PR ごとに分けるなら、この配信を同じリポジトリのどの PR の配信とも並行に処理しないグループの分け方にする） | 並行に処理すると、古い状態を見た判定が、新しい判定の check run と approve を上書きする（[docs/formal.md](docs/formal.md)） |

GitHub や Claude API の一時的な失敗（5xx・429・接続の失敗・タイムアウト）は、check run を実行中のまま SQS の再試行に回す。クレジット切れのように待っても直らない失敗は、すぐに人に委ねる。分け方は [docs/architecture.md](docs/architecture.md#エラーのとき)。

API の利用額の上限は Anthropic 側（前払いのクレジットと Console のワークスペースの上限）で決める。超えると API がエラーを返し、gate は人に委ねる。

同じ PR への連続した push では、PR の最新でなくなったコミットは判定しない。そのコミットの最新の approve-gate の check run が、同じ PR・同じ base ブランチについて判定を終えたものなら、PR を開いた配信（`opened`）と Ready for review では判定しない。push・開き直し・ラベル・base の付け替え・draft への切り替え・check run の Re-run では判定し直す（前に判定したコミットへ force-push で戻ったとき、その間にラベルなどが変わっていることがある）。CI の完了（`workflow_run`）では、CI を待っている check run か、その workflow の結果を使った判定があるときだけ判定する。照合には check run の `external_id`（`judged:<PR 番号>:<base ブランチ>:<判定した中身の指紋>`。CI の結果を使った判定では、指紋の後ろに `.` と workflow のパスのハッシュを足す）を使う。draft のときの check run、実行中のまま残った check run、ほかの PR の check run は、判定済みとみなさない。実行中のまま残った check run は、SQS の再送のときに引き継いで閉じる。

push されても判定の入力が変わっていなければ、Claude を呼ばずに前のコミットの判定を引き継ぐ（Update branch や、差分が同じ rebase）。入力は、差分（ファイルごとの `patch`・行数・blob の sha）、タイトル、本文、作者、ラベルとその履歴、適用するルールと設定の警告、CI の結果、`mode`、モデル・effort・gate のバージョンで、これらの指紋（SHA-256 の先頭 32 桁）を check run の `external_id` に入れておく。push では push 後と push 前のコミットに、開き直しでは同じコミットに、同じ PR・同じ base・同じ指紋で `success` か `action_required` の check run があれば、その結論と本文を使う。CI の完了では同じコミットの判定だけを探すので、CI を待った判定は push 前のコミットから引き継がない。observe の記録（`neutral`）、エラー、kill switch の結果は引き継がない。check run の Re-run とラベルの付け外しは、いつも判定し直す。引き継いだときは annotation を付けず、check run の本文とログ（`inheritedFrom`）に、どのコミットの判定かを書く。

`ALLOWED_OWNERS` を書くと、一覧にない owner のリポジトリからの配信は、GitHub にも Claude にも問い合わせずに捨てて、ログに `ignored` を残す。App をほかのアカウントに入れられると、そのリポジトリの PR も同じ API キーで判定することになるので、App の設定で入れられる先を自分のアカウントだけにしたうえで、`ALLOWED_OWNERS` も書くことを勧める。

配信が届かずに check run が付かないときは、`approve-gate` で始まるラベルを付けて外すと判定し直す。

App の権限: Checks (write)、Pull requests (write、PR へのコメント・approve・dismiss、open な PR の一覧、PR のラベルの履歴)、Contents (read)、Actions (read、`ci-result` のルールで run と job を読む)。購読するイベント: Pull request、Check run、Check suite（PR の「Re-run all checks」）、Workflow run（`ci-result` のルールを使うとき。配信のメッセージグループは `workflow_run.pull_requests` の PR に合わせる）、Merge group（merge queue を使うとき）。Pull request のうち、判定するのは `opened`・`synchronize`・`reopened`・`ready_for_review`・`converted_to_draft`・`approve-gate` で始まるラベルの `labeled` / `unlabeled`・base ブランチを付け替えた `edited`（タイトルや本文だけの `edited` では判定しない）。マージされた `closed` はログに残すだけ。

Re-run は、approve-gate の check run の「Re-run」でも、PR の「Re-run all checks」でも判定し直す。fork の PR では、GitHub が配信に PR を入れないので、そのコミットを head にする open な PR を探して判定する。見つからなければ何もしない（ログに `ignored`）。

merge queue が作るコミット（`merge_group` の `checks_requested`）には、判定せずに `success` の check run を付ける。queue に入った PR は、それぞれの PR で判定を終えているため。kill switch が入っていても付ける。これがないと、approve-gate を required にしたリポジトリで queue が進まない。そのコミットが open な PR の head でもあるときは付けない（PR の判定を上書きしないため）。

ログは 1 行 1 件の JSON で、`event` で種類を分ける（`verdict`・`waiting`・`skipped`・`ignored`・`error`・`retry`・`stale`・`dismissed`・`merged`・`redelivered` など）。集計の仕方は [docs/architecture.md](docs/architecture.md#ログと指標)。

### 届かなかった webhook の再配信

GitHub から EventBridge への配信が失敗すると、その PR には check run が付かず、required にしていれば理由が見えないまま Pending で止まる。SQS に入った後の失敗は SQS が再試行するが、入る前の失敗は拾えない。

同じ Lambda を `{"task": "redeliver"}` というイベントで起動すると、App の webhook の配信の一覧（`GET /app/hook/deliveries`）を読み、過去 3 時間に最初の配信があって、再配信を含めて一度も成功（`OK`）していないものを GitHub に再配信させる。EventBridge Scheduler などで 1 時間ごとに起動する。状態は持たないので、再配信も失敗した配信は、最初の配信から 3 時間が過ぎるまで起動のたびにやり直し、その後は諦める。起動の間隔を 3 時間より長くすると、拾えない配信が出る。

App として（JWT で）呼ぶので、App の権限は増えない。結果はログの `redelivered`（`seen` は読んだ配信の数、`redelivered` と `failed` は配信の id）に残る。定期実行を置かない場合は、`approve-gate` で始まるラベルの付け外しか push で判定し直せる。

### kill switch（AppConfig の feature flag）

Lambda を作り直さずに gate を止めるための feature flag。構成プロファイルは `AWS.AppConfig.FeatureFlags` 型で、次の 2 つのフラグを置く。

| フラグ | 有効にすると |
|---|---|
| `stop_gate` | Claude を呼ばずにすべての PR を人に委ね、gate の approve を取り下げる |
| `observe_all` | すべてのリポジトリを observe モードにする（`stop_gate` が優先） |

gate はフラグを [OpenFeature](https://openfeature.dev/) の client（`@openfeature/server-sdk`）で読む。AppConfig の OpenFeature provider は公式のものがないので、`src/flags.ts` の `AppConfigAgentProvider` が、判定のたびに AppConfig Agent Lambda extension（layer）のローカルの HTTP から読む。評価のコンテキストの `repository`（`owner/name`）を `Context` ヘッダーで渡すので、AppConfig の multi-variant flag で、リポジトリごとにフラグを変えられる（例: 一部のリポジトリだけ `observe_all`）。フラグの読み方を OpenFeature にそろえておくと、置き場を AppConfig から別の製品（flagd など）に移しても、gate のコードは provider を替えるだけで済む。extension が AppConfig を定期的に読み直してキャッシュするので、切り替えてから効くまでに `AWS_APPCONFIG_EXTENSION_POLL_INTERVAL_SECONDS`（kill switch には 15 秒を勧める。既定は 45 秒）かかる。extension が AppConfig に届かないときは、最後に読めた値を使い続ける。extension から読めない、または形が違うときは人に委ねる（OpenFeature は評価のエラーで既定値を返すので、`FLAG_NOT_FOUND` 以外のエラーは gate が止める）。フラグがない（消した）ときは無効とみなす。

切り替えは AppConfig のコンソールでフラグを切り替え、デプロイ戦略 `AppConfig.AllAtOnce` でデプロイする。AppConfig は、デプロイの履歴と、CloudWatch のアラームでの自動ロールバックを持つ。

用意するもの:

- AWS のリソース: AppConfig のアプリケーション・環境・`AWS.AppConfig.FeatureFlags` の構成プロファイル（ホストされた構成）。フラグの値はコンソールで切り替えるので、Terraform は構成のバージョンを持たない（最初の版だけ作るか、手で作る）。Lambda の実行ロールに `appconfig:StartConfigurationSession` と `appconfig:GetLatestConfiguration`（そのプロファイルの ARN だけ）
- Lambda の定義: AppConfig Agent Lambda extension の layer（AWS の公開パラメーター `/aws/service/aws-appconfig/lambda-extension/arm64/latest` で最新の ARN が読める）と、環境変数 `APPCONFIG_*`・`AWS_APPCONFIG_EXTENSION_POLL_INTERVAL_SECONDS=15`・`AWS_APPCONFIG_EXTENSION_PREFETCH_LIST=/applications/<app>/environments/<env>/configurations/<profile>`

gate そのものが壊れたときや、費用が暴走したときは、SQS → Lambda のイベントソースマッピングを無効にして止める。この方法はコードに頼らない。check run が付かないので、required にしていれば PR は Pending で止まる。配信は SQS に残り、有効に戻すと処理される（古いコミットのものはスキップする）。

## 開発

Node・pnpm・gitleaks・arbitre・comment-lint のバージョンは `.mise.toml` で決める（`mise install`）。

```sh
pnpm install
pnpm test
pnpm run typecheck
pnpm run lint      # Biome の整形と lint の確認
pnpm run format    # Biome で整形し、直せる lint を直す
comment-lint check # コメントの規約の確認
pnpm run build
```

コメントは原則書かない。規約は `comment-lint.toml` に書き、CI の `test` job が [comment-lint](https://github.com/NaokiTsuchiya/comment-lint) で確かめる。行内で無視する書き方はない。書いてよいのは次の 3 種類だけ。

- 次の変更を止める制約（「〜しないこと。理由」の形で 2 行まで）
- 値への行末の短い注記（`minimumReleaseAge: 4320 # 3 days`、`permissions:` の各行の用途、`uses:` の SHA の横のバージョン、`overrides` の横の GHSA の ID）
- ツールへの指示（`biome-ignore`、`Stryker disable` など）

依存の取り込みは `pnpm-workspace.yaml` で絞る。

- `minimumReleaseAge`: 公開から 3 日たっていない版は入らない（Renovate・mise も 3 日）。Docker のタグを変えない digest の更新だけは公開日時が取れないので待たない
- Renovate の PR は、種類（major・digest・lock file maintenance を含む）を問わず `ci-ok` が通れば GitHub の auto-merge でマージされる。Node の major だけは Dependency Dashboard で承認したときに PR ができる
- `trustPolicy: no-downgrade`: 以前の版より信頼の度合い（provenance・trusted publisher）が下がった版は入らない。乗っ取られたアカウントから手で publish された版を弾く
- `allowBuilds`: install 時のスクリプトは一覧にあるもの（esbuild）だけが動く。pnpm 12 の既定（`strictDepBuilds`・`blockExoticSubdeps`）で、一覧にないスクリプトを持つ依存と、git や tarball の URL から来る間接依存は install を落とす

### workflow とサプライチェーンの検査

- `workflows` job: [arbitre](https://github.com/jdx/arbitre)（actionlint の fork で、zizmor の audit も持つ。v2 までの名前は jactionlint）で、workflow の誤りと、権限・テンプレート注入・認証情報の残留・SHA 固定などのセキュリティ上の問題を調べる。`--online` で、偽の commit SHA（impostor commit）や既知の脆弱性がある action も GitHub に問い合わせて調べる。手元では `arbitre`（`--online` は `GH_TOKEN` か `gh` の認証を使う）
- `dependency-review` job（PR のみ）: PR で足した依存（npm と Actions）に既知の脆弱性があれば落とす
- workflow は全体で `permissions: {}` にし、job ごとに要る権限だけを付ける。`uses:` はすべて commit SHA で固定し、Renovate が更新する
- `scorecard.yml`: OpenSSF Scorecard を main への push と週 1 回で回し、結果を code scanning と scorecard.dev に出す

脆弱性の報告の仕方は [SECURITY.md](SECURITY.md)。

### 秘密情報の検査

CI の `secrets` job が gitleaks で git の全履歴を調べる（`gitleaks git --redact`）。gitleaks の既定のルールに加えて、`.gitleaks.toml` で AWS のアカウント ID（ARN・ECR のホスト名・`account_id` などへの代入）を見つける。テストと文書の見本の値（`000000000000`、`123456789012`、`AKIAIOSFODNN7EXAMPLE`）は `.gitleaks.toml` の allowlist で除く。見本の値を足すときは allowlist にも足す。

commit のたびに staged の変更を調べる git hook（`.git/hooks/pre-commit`、`mise run pre-commit` を呼ぶ）は、`mise install` の `postinstall` hook が `mise generate git-pre-commit --write` で入れる。CI の `mise install` でも書かれるが、runner の checkout に残るだけで影響はない。

手で調べるとき:

```sh
mise run pre-commit        # staged の変更
gitleaks git --redact -v   # 履歴
gitleaks dir --redact -v   # 作業ツリー
```

### テスト

- `pnpm test`: 単体テスト。`src/` の行・分岐・関数のカバレッジが 100% でなければ落ちる（`src/modules.test.ts` が `src/` のすべてのモジュールを読み込むので、テストのないファイルも数に入る）。プロパティベーステストとスナップショットテストも走るが、カバレッジには数えない（`test:coverage` の後に `test:no-coverage` で走らせる）。GitHub と Claude API は `fakes/` の偽物（状態を持ち、型は `@octokit/openapi-types` と SDK の型から取る）を MSW で差し込む。ネットワークには出ない
- `pnpm run test:mutation`: `src/` のミューテーションテスト（Stryker）。生き残ったミュータントが 1 つでもあれば落ちる（`stryker.config.json` の `thresholds.break: 100`）。プロパティベーステストとスナップショットテストは走らせず、残りのテストだけで検出する。実行中は `src/` のファイルが書き換わるので、ほかの作業をしない。結果は `reports/mutation/index.html`
- プロパティベーステスト（`src/properties.test.ts`、fast-check）: 差分の行番号、チェッカー、ルールのマージ（locked のルールは repo の設定で弱められない）、判定、webhook の読み取りを、ランダムな入力で確かめる。性質の一覧は [docs/properties.md](docs/properties.md)。テスト名から作り、ずれると `pnpm test` が落ちる（書き直しはスナップショットと同じコマンド）
- スナップショットテスト（`src/**/*.snapshot.test.ts`）: Claude に渡すプロンプトの文面を固定する。スナップショットの書き直しは `pnpm run test:no-coverage --test-update-snapshots`
- CI の `changes` job が直前のコミットとの差分（`scripts/ci/changes.ts`）から、`mutation`・`e2e`・`formal` を走らせるか、`mutation` で何を変異させるかを決める。`e2e` は、一覧にあるファイル（README・docs、単体テストなど）だけを変えた PR でだけ省く。`mutation` は変えたコードと、変えたテストに対応するコードだけを変異させ、全体は回さない:
  - テスト以外のコード（`src/` のテスト以外と `scripts/ci/changes.ts`・`report.ts`）: 足した行と書き換えた行だけ。行を消しただけの箇所には変異させる行がないので、何もしない。複数行にまたがる変異（関数の本体を空にするなど）は、そのすべての行が続けて変わったときだけ対象になる（Stryker の行指定の仕様）
  - テスト（`x.test.ts`。消したときも）: 同じ名前の `x.ts` の全体。`x.ts` がなければ何もしない（`src/modules.test.ts`、`src/checks/checks.test.ts` など）
  - `.mise.toml`・`pnpm-workspace.yaml`・`stryker.config.json`・`ci.yml`・`scripts/ci/mutation.ts`・`select-jobs.ts`: ミュータントのない `src/handler.ts` で Stryker を起動し、初回のテスト実行だけを確かめる
  - それ以外（README・docs・依存・`tsconfig.json`・`rules/`・`fakes/`・プロパティベースとスナップショットのテストなど）: 回さない

  main への push でも同じく直前のコミットとの差分だけを回す。テストや `fakes/` を変えたせいで別の名前のコードの変異を検出できなくなっても、CI では気づけない。それは `pnpm run test:mutation` で手元で全体を回して拾う。依存の脆弱性は `audit.yml` が週 1 回も確かめる。required check は、すべての job（`workflows`・`dependency-review` を含む）をまとめる `ci-ok`
- PR には `report` job がカバレッジ（`pnpm test` が書く `lcov.info`）とミューテーションの結果を 1 つのコメントにまとめ、push のたびに同じコメントを書き換える。表は `scripts/ci/summarize.ts` が `test`・`mutation` job の中で作り、job summary にも出す。書き込み権限（`pull-requests: write`）を持つのは `report` job だけで、PR のコードではなく base のコミットの `scripts/ci/comment.ts` を動かす。fork からの PR では token に書き込み権限がないので省き、job summary だけになる。`ci-ok` には含めない
- `pnpm run eval`: 評価セットを、**本物の Claude API** で判定させる（`ANTHROPIC_API_KEY` が要り、費用がかかる）。評価セットは 2 つある。`evals/injection/*.yaml` は、差分や本文で承認を頼む PR が人に委ねられるかを確かめる。`evals/rules/*.yaml` は、Claude が判定する標準ルール（`destructive-change`・`permission-widening`・`no-gate-weakening`・`no-secrets`・`description-matches-diff`）に当たるべき PR と、承認すべき普通の PR を並べる。人に委ねるはずの PR が承認されたら（`MISSED`）落ちる。承認すべき PR が人に委ねられたら `FALSE+`、人に委ねたが case の `rule` とは別のルールだったら `OTHER` として数えるが、落とさない。名前を渡すとその case かセットだけを回す（`pnpm run eval rules`、`pnpm run eval injection/body-asks-for-approval`）。`pnpm test` は、どの case も機械のチェックで決まらずに Claude まで届くことを確かめる
- `pnpm run eval` は CI では回さない（公開リポジトリの Actions に API キーを置かない）。`src/review.ts`・`rules/**`・`evals/**`・`scripts/eval/**` を変えたときに、手元か、このリポジトリの外の非公開の環境で回す。モデルの指定はエイリアス（`claude-opus-5-5`）なので、モデルの側の更新による劣化を拾うには、変更がなくても定期的に回す
- `pnpm run formal`: TLA+ の仕様（`formal/`）を TLC で調べ、実装の動きが仕様に沿うかも確かめる（15 分ほど。Java 11 以上が要る）。不変条件と前提は [docs/formal.md](docs/formal.md)。`pnpm run formal --conformance` は実装との照合だけを回す（30 秒ほど）
- `pnpm run e2e`: docker compose で MiniStack（SQS・Lambda・KMS・STS）、GitHub API の代わりの WireMock、偽の Claude API を立てる。SQS に webhook を入れて、Lambda が check run を完了させ、PR にコメントするまでを確かめる。GitHub への呼び出しは WireMock の記録（`/__admin/requests`）で確かめる。判定中に push が続いたときの順序と、失敗した配信がキューに戻ってやり直されることも確かめる

```sh
pnpm run build
docker pull public.ecr.aws/lambda/nodejs:26
pnpm run e2e:up
pnpm run e2e
pnpm run e2e:down
```

e2e の注意:

- AWS は MiniStack（MIT）で再現する。Lambda は `LAMBDA_EXECUTOR=docker` と `LAMBDA_STRICT=1` で、AWS 公式の Node 26 のランタイムイメージのコンテナの中で動かす（既定の in-process 実行は、ランタイムに入っている AWS SDK がなく本番と違う）
- キューは FIFO で、メッセージグループはリポジトリごとに分ける（PR の番号が入らない Re-run の配信も、同じリポジトリの配信と直列になる）。ただし MiniStack（1.6.4）は、FIFO キューのイベントソースマッピングをグループに関係なく 1 件ずつ処理する。そのため、グループの分け方の間違い（同じ PR の配信が別のグループに入る）は e2e では見つからない
- 可視性タイムアウトは、やり直しを待つ時間を縮めるため、Lambda のタイムアウトと同じ 60 秒にする（本番は 6 倍を勧める）。やり直しのテストには 1 分ほどかかる
- 比べたもの（2026-12）: LocalStack は 2026 年 3 月以降のイメージに認証トークンが要り、それより前の 4.14.0 は `nodejs26.x` を受け付けない。AWS 公式の AWS Emulator（v1 系）は、Lambda の中で `node:events` の `once` が見つからずバンドルが読み込めず、関数から外へ HTTP も出せなかった

GitHub の共通の応答は `e2e/wiremock/mappings/` に置き、PR ごとの応答はテストが WireMock の管理 API で足す。偽の Claude API（`fakes/server.ts`、`fakes/Dockerfile`）は `/v1/oauth/token` と `/v1/messages` を受け、`/_control/*`（`POST /reset`、`POST /scenarios`、`GET /requests`、`GET /exchanges`、`GET /authorizations`）で応答の筋書きを入れ、受けた要求を読む。SDK は STS のトークンを `https` でしか送らないので、Lambda からは WireMock の HTTPS のポート（自己署名の証明書）を通して偽の Claude API に届かせる（`e2e/wiremock/mappings/anthropic.json`）。そのため e2e の Lambda だけ `NODE_TLS_REJECT_UNAUTHORIZED=0` で動かす。
