# 形式検証

webhook の配信を受けてから check run と approve を書くまでを TLA+ の仕様（`formal/ApproveGate.tla`）に書き、モデル検査器 TLC で、起こりうる順序をすべて調べる。push・ラベル・base の付け替えが判定の途中に割り込む、Lambda が途中で落ちる、配信が重複する、といった順序の組み合わせは、テストの例だけでは調べきれないため。

## 不変条件

| 名前 | いつ | 内容 |
|---|---|---|
| `PassingWasJudged` | いつでも | draft でない open な PR で check が通っているなら、そのコミット自身の差分を読んで、承認してよいと判定している |
| `PassingIsCurrent` | 配信を処理し終えたとき | check が通っているのは、今の head・base・ラベルで承認してよいときだけ |
| `ApprovalIsCurrent` | 配信を処理し終えたとき | gate の approve が残っているのは、今の head・base・ラベルで承認してよいときだけ |
| `NeverStuck` | 配信を処理し終えたとき | head の check run は閉じているか、走っている CI を待っている |

CI の結果を使う設定（`ci-result` のルール）では、`PassingWasJudged` に「CI の結果を読んでいる」を足す。「承認してよい」には、CI の結果が人に委ねるものでないことを含める。CI が走り直している間は、前の結果での判定を今の判定とみなす。

「配信を処理し終えたとき」の 3 つは、webhook が届いて判定が終わるまでの間は保証しない。たとえば、承認したあとで `approve-gate/human` のラベルを付けても、判定し直すまでは前の結果が残る。

## 状態遷移

gate の動きを、配信 1 件の処理と、1 つのコミットの check run に分けて示す。図は手で書いたもので、正は `formal/ApproveGate.tla`。

### 配信 1 件の処理

状態の名前は仕様の `pc`、矢印は GitHub の呼び出し 1 回（配信の受け取りを除く）。どの矢印の間にも、push・ラベル・base の付け替えなどが割り込みうる。

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> load: 配信を受け取る
  load --> list: PR を読む
  list --> idle: 判定しない
  list --> settle: 判定済みで、合格でない
  list --> start: 新しく判定
  list --> labels: 実行中のものを引き継ぐ
  list --> finish: 引き継ぐ（draft）
  start --> labels: check run を作る
  start --> finish: check run を作る（draft）
  labels --> judge: ラベルの履歴を読む
  judge --> finish: 差分を読んで判定する
  judge --> ci: CI の結果が要る
  ci --> finish: CI の結果を読む
  ci --> recheck: CI が終わっていない
  finish --> recheck: check run を閉じる
  recheck --> idle: 変わった
  recheck --> settle: 変わっていない
  settle --> idle: approve を付ける・取り下げる
```

`list` では check run を読み、PR が閉じている・head が古い・判定済みのときは判定しない。判定済みでも合格でなければ、approve を取り下げてから終える。`recheck` では PR を読み直し、判定の間に変わっていれば PR に触らずに終える。どこで落ちても `idle` に戻り、配信は SQS に戻って `load` からやり直す。判定がエラーになったときと、差分が別のコミットのものだったときは、「人に委ねる」として `finish` に進む。

### 1 つのコミットの check run

required check を通るのは「合格」だけ。「判定済み」は、同じ PR と base について判定を終えた印（`external_id` の `judged:`）が付いていることを指す。

```mermaid
stateDiagram-v2
  state "なし" as none
  state "実行中" as running
  state "合格（success、判定済み）" as success
  state "人に委ねる（action_required、判定済み）" as human
  state "draft（action_required、未判定）" as draft
  [*] --> none
  none --> running: 判定を始める
  running --> running: 途中で落ち、再送で引き継ぐ
  running --> running: CI を待ち、終わったら引き継ぐ
  running --> success: 承認してよい
  running --> human: 承認できない・エラー
  running --> draft: PR が draft
  success --> running: 判定し直す
  human --> running: 判定し直す
  draft --> running: Ready for review など
```

判定し直すのは、push（前のコミットへ戻る force-push を含む）・開き直し・ラベル・base の付け替え・draft への切り替え・Re-run のときと、待っていた CI や判定に使った CI が終わったとき。閉じた check run は書き換えず、新しく作る。required check は最新の check run で決まるので、図は最新のものの状態を示す。

## 調べ方

`pnpm run formal` は次の 3 つを確かめる。CI では `formal` job が回す。

1. **実装との照合:** 本物の `src/worker.ts` を、GitHub への呼び出しごとに止めながら動かす。その間に push や失敗を乱数で割り込ませて、500 本の動きを記録する（`formal/traces.ts`。シードは固定）。どの記録も仕様で起こりうる動きであることを TLC で確かめる（`formal/Conformance.tla`）。コードだけ、または仕様だけを変えると、ここで落ちる
2. **守りを外したとき:** 仕様から守りを 1 つずつ外し、不変条件の反例が出ることを確かめる。不変条件が何も調べていない状態になっていないことの確認と、それぞれの守りがなぜ要るかの記録を兼ねる
3. **不変条件の検査:** 実装どおりの仕様で、PR への変更と失敗が何回起きても不変条件が成り立つことを確かめる（`formal/Unbounded.tla`。CI の結果を使わない設定ではコミット 2 つ・base 2 つ、使う設定ではコミット 2 つ・base 1 つ）

3 で回数に上限を置かずに済むのは、この先の動きと不変条件に関わらない違いを捨てて、状態をまとめるから。たとえば、gate はコミットの最新の check run しか見ないので、それより古い check run が何件あっても同じ状態とみなす。何をまとめるかは `Same` に書く。また、間に PR の変更や失敗が挟まっても結果が変わらない手は、続けて進めて調べる順序を減らす（`Private`）。gate が読む値を増やしたときは `Same` にも足す。足さないと、違う状態を同じとみなして反例を見逃す

| 外す守り | 起こること |
|---|---|
| 同じ PR の配信を直列に処理する | 古い状態を見た判定が後から書き込み、新しい判定を上書きする |
| 差分がどのコミットのものかを確かめる | 判定の途中で push すると、別のコミットの差分で合格した check が、読んでいないコミットに付く |
| draft を `neutral` で閉じない | Ready for review にした直後、判定していないのに required check が通る |
| push のたびに判定し直す | 承認済みのコミットから push し、`approve-gate/human` が付いたあとで元のコミットに force-push で戻すと、前の合格がそのまま使われる |
| CI を待つ間は承認を取り下げる | 承認済みの PR に push すると、新しいコミットの CI を待つ間、前の approve が残る |
| CI が走り直したら判定し直す | 走り直した CI の結果が変わっても、前の結果での合格が残る |
| 判定済みとして飛ばす配信でも、合格でなければ approve を取り下げる | 人に委ねる判定を書いた直後に落ちると、やり直した配信が飛ばされ、前の approve が残る |
| 開き直した PR を判定し直す | 閉じている間に `approve-gate/human` が付いても、開き直すと前の合格がそのまま使われる |

落ちたときは、TLC が反例を 1 手ずつ出す。照合で `Deadlock reached` と出たら、最後の状態の `trace` と `at` が、`formal/.cache/Traces.tla` の何本目の記録の何手目で食い違ったかを示す。

## 前提と、扱っていないこと

前提が崩れると、不変条件は保証されない。

- 同じ PR の配信は直列に処理する。コードではなく、SQS の設定で守る（[README](../README.md) のデプロイの設定）。PR の入っていない Re-run の配信（fork の PR）は、コミットから PR を引いてから同じ処理に入るので、この配信にも同じ前提が要る
- 失敗した配信は、いつか処理される（DLQ に行かない）。GitHub から届かなかった配信は、定期実行の再配信で拾う（[README](../README.md#届かなかった-webhook-の再配信)）。置かないなら、届かない配信はないものとする
- CI の結果を使う設定では、対象のコミットの CI がいつか終わり、終わったときに PR の番号が入った webhook が届く
- approve の付与・dismiss と、その前の PR の読み直しは失敗しない。失敗したときは再試行しないので、`ApprovalIsCurrent` は破れうる。check run は先に閉じているので、ほかの不変条件は崩れない
- 削除だけの差分では、差分がどのコミットのものかを確かめられない（GitHub が削除したファイルに base 側のコミットを返すため）

扱っていないこと:

- ルールの合成と判定の中身、Claude の判定の正しさ。仕様では「そのコミットをその base に承認してよいか」という真偽値にしている（ルールの合成は `src/properties.test.ts`、Claude の判定は `pnpm run eval`）
- 判定の引き継ぎ。入力の指紋が同じなら判定も同じとみなす
- 複数の PR が head のコミットを共有する場合（`shared-head`）、observe モード、kill switch
- merge queue のコミットに判定せずに付ける `success`。そのコミットを head にする PR を開くと、開いた配信を処理し終えるまで `PassingWasJudged` は成り立たない（[architecture.md](architecture.md#merge-queue)）
- コミットや base が 3 つ以上ある場合の網羅。照合では、コミット 3 つ・変更 5 回・失敗 2 回までの動きを乱数で調べる
