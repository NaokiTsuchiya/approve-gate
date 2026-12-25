----------------------------- MODULE ApproveGate -----------------------------
(***************************************************************************)
(* 1 つの PR について、webhook の配信から check run と approve を書くまで。      *)
(* worker の 1 ステップは、src/worker.ts が GitHub を呼ぶ 1 回に当たる。       *)
(* 前提と、扱っていないことは docs/formal.md に書く。                          *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  Commits,     \* PR の head になりうるコミット
  Bases,       \* base ブランチ
  Workers,     \* 同時に動く Lambda。1 つなら、同じ PR の配信を直列に処理する
  MaxChanges,  \* 人や CI が PR を変える回数の上限
  CiModes,     \* CI の結果を使う設定（ci-result のルール）があるか。両方を調べるなら {TRUE, FALSE}
  MaxFaults,   \* 失敗（途中で落ちる・重複配信・判定のエラー）の回数の上限
  Weaken       \* 外す守り。空なら実装どおり

Weakenings == {"unpinned-files", "draft-neutral", "trust-returned-head", "trust-reopened",
               "approved-while-waiting", "trust-ci-rerun", "unmarked-ci-verdict"}

ASSUME Weaken \subseteq Weakenings

VARIABLES
  safe,       \* 承認してよい <<コミット, base>>。ルールと Claude の判定をまとめたもの
  pr,         \* PR の今の状態。human は approve-gate/human のラベル
  usesCi,     \* CI の結果を使う設定があるか
  ci,         \* コミットごとの CI。running・ok・bad（結果が人に委ねるものか、CI の失敗）
  checks,     \* gate の check run。添字が id
  approvals,  \* 有効な gate の approve が付いているコミット
  queue,      \* 処理を待つ配信
  jobs,       \* worker ごとの処理中の配信
  changes, faults

vars == <<safe, usesCi, ci, pr, checks, approvals, queue, jobs, changes, faults>>

None == "none"
Idle == [pc |-> "idle"]

---------------------------------------------------------------------------
\* 判定

Approvable(head, base, human) == ~human /\ <<head, base>> \in safe

\* CI が走り直している間は、前の結果での判定を今の判定とみなす
ApprovableNow == Approvable(pr.head, pr.base, pr.human) /\ (usesCi => ci[pr.head] # "bad")

ChecksOn(head) == {i \in DOMAIN checks : checks[i].head = head}

Latest(head) ==
  IF ChecksOn(head) = {} THEN 0
  ELSE CHOOSE i \in ChecksOn(head) : \A j \in ChecksOn(head) : j <= i

\* required check は、最新の check run が success か neutral なら通る
Passing ==
  LET i == Latest(pr.head) IN i # 0 /\ checks[i].result \in {"success", "neutral"}

---------------------------------------------------------------------------
\* PR への変更。それぞれが webhook を 1 件送る

Rerun(event) ==
  CASE event = "opened" -> FALSE
    [] event = "ready_for_review" -> FALSE
    [] event = "synchronize" -> "trust-returned-head" \notin Weaken
    [] event = "reopened" -> "trust-reopened" \notin Weaken
    [] OTHER -> TRUE

Deliver(event, head) ==
  queue' = queue \cup {[id |-> changes', event |-> event, head |-> head]}

Change(event, next) ==
  /\ changes < MaxChanges
  /\ changes' = changes + 1
  /\ pr' = next
  /\ Deliver(event, next.head)
  /\ UNCHANGED <<safe, usesCi, ci, checks, approvals, jobs, faults>>

Push(c) == pr.open /\ c # pr.head /\ Change("synchronize", [pr EXCEPT !.head = c])
Retarget(b) == pr.open /\ b # pr.base /\ Change("edited", [pr EXCEPT !.base = b])
Label == ~pr.human /\ Change("labeled", [pr EXCEPT !.human = TRUE])
Unlabel == pr.human /\ Change("unlabeled", [pr EXCEPT !.human = FALSE])
ToDraft == pr.open /\ ~pr.draft /\ Change("converted_to_draft", [pr EXCEPT !.draft = TRUE])
ToReady == pr.open /\ pr.draft /\ Change("ready_for_review", [pr EXCEPT !.draft = FALSE])
Close == pr.open /\ Change("closed", [pr EXCEPT !.open = FALSE])
Reopen == ~pr.open /\ Change("reopened", [pr EXCEPT !.open = TRUE])
Rerequest == pr.open /\ Latest(pr.head) # 0 /\ Change("rerequested", pr)

\* CI が終わる。開いている PR がなければ、webhook に PR の番号が入らない
CiFinish(c, result) ==
  /\ usesCi
  /\ ci[c] = "running"
  /\ changes < MaxChanges
  /\ changes' = changes + 1
  /\ ci' = [ci EXCEPT ![c] = result]
  /\ IF pr.open THEN Deliver("ci", c) ELSE UNCHANGED queue
  /\ UNCHANGED <<safe, usesCi, pr, checks, approvals, jobs, faults>>

\* CI を走らせ直す。終わるまで webhook は来ない
CiRerun(c) ==
  /\ usesCi
  /\ ci[c] # "running"
  /\ changes < MaxChanges
  /\ changes' = changes + 1
  /\ ci' = [ci EXCEPT ![c] = "running"]
  /\ UNCHANGED <<safe, usesCi, pr, checks, approvals, queue, jobs, faults>>

---------------------------------------------------------------------------
\* gate の処理

Goto(w, job) == jobs' = [jobs EXCEPT ![w] = job]

Take(w, d, duplicated) ==
  /\ jobs[w].pc = "idle"
  /\ d \in queue
  /\ duplicated => faults < MaxFaults
  /\ faults' = IF duplicated THEN faults + 1 ELSE faults
  /\ queue' = IF duplicated THEN queue ELSE queue \ {d}
  /\ Goto(w, IF d.event = "closed" THEN Idle ELSE [pc |-> "load", d |-> d])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, changes>>

Load(w) ==
  /\ jobs[w].pc = "load"
  /\ Goto(w, [pc |-> "list", d |-> jobs[w].d, seen |-> pr])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

DraftVerdict ==
  [result |-> IF "draft-neutral" \in Weaken THEN "neutral" ELSE "action_required",
   judged |-> FALSE, read |-> None, ci |-> FALSE]

ErrorVerdict == [result |-> "action_required", judged |-> TRUE, read |-> None, ci |-> FALSE]

WaitingVerdict == [result |-> "waiting", judged |-> FALSE, read |-> None, ci |-> FALSE]

\* draft は差分を読まずに終える
Begin(job, id) ==
  IF job.seen.draft
  THEN [pc |-> "finish", d |-> job.d, seen |-> job.seen, id |-> id, verdict |-> DraftVerdict]
  ELSE [pc |-> "labels", d |-> job.d, seen |-> job.seen, id |-> id]

List(w) ==
  LET job == jobs[w]
      i == Latest(job.d.head)
      judged == i # 0 /\ checks[i].judged /\ checks[i].base = job.seen.base
      resumable == i # 0 /\ checks[i].result = None /\ checks[i].base = job.seen.base
      \* CI の完了は、それを待っている判定と、CI の結果を使った判定にだけ関わる
      unused == job.d.event = "ci" /\ ~resumable
                /\ (judged => ~checks[i].ci \/ "trust-ci-rerun" \in Weaken)
  IN
  /\ job.pc = "list"
  /\ Goto(w,
       CASE ~job.seen.open -> Idle
         [] job.seen.head # job.d.head -> Idle
         [] unused -> Idle
         [] judged /\ ~Rerun(job.d.event) -> Idle
         [] resumable -> Begin(job, i)
         [] OTHER -> [job EXCEPT !.pc = "start"])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

Start(w) ==
  LET job == jobs[w] IN
  /\ job.pc = "start"
  /\ checks' = Append(checks,
       [head |-> job.d.head, base |-> job.seen.base, result |-> None, judged |-> FALSE,
        read |-> None, ci |-> FALSE])
  /\ Goto(w, Begin(job, Len(checks) + 1))
  /\ UNCHANGED <<safe, usesCi, ci, pr, approvals, queue, changes, faults>>

\* ラベルの履歴を読む。Load より後に付いたラベルも、ここで見える
Labels(w) ==
  LET job == jobs[w] IN
  /\ job.pc = "labels"
  /\ Goto(w, [pc |-> "judge", d |-> job.d, seen |-> job.seen, id |-> job.id,
              human |-> job.seen.human \/ pr.human])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

\* 差分の API はコミットを指定できず、いつも PR の今の head の差分を返す
Judge(w) ==
  LET job == jobs[w]
      moved == pr.head # job.d.head
      verdict ==
        IF moved /\ "unpinned-files" \notin Weaken THEN ErrorVerdict
        ELSE [result |-> IF Approvable(pr.head, job.seen.base, job.human)
                         THEN "success" ELSE "action_required",
              judged |-> TRUE, read |-> pr.head, ci |-> FALSE]
      \* 機械のチェックで人に委ねると決まれば、CI は待たない
      needsCi == usesCi /\ ~job.human /\ verdict # ErrorVerdict
  IN
  /\ job.pc = "judge"
  /\ Goto(w, [pc |-> IF needsCi THEN "ci" ELSE "finish", d |-> job.d, seen |-> job.seen, id |-> job.id, verdict |-> verdict])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

\* CI の結果を読む。まだ終わっていなければ、check run を実行中のままにして配信を終える
ReadCi(w) ==
  LET job == jobs[w]
      state == ci[job.d.head]
      verdict == [job.verdict EXCEPT !.ci = TRUE,
                                     !.result = IF state = "ok" THEN @ ELSE "action_required"]
  IN
  /\ job.pc = "ci"
  /\ Goto(w, IF state = "running"
             THEN [job EXCEPT !.pc = IF "approved-while-waiting" \in Weaken THEN "idle" ELSE "recheck",
                              !.verdict = WaitingVerdict]
             ELSE [job EXCEPT !.pc = "finish", !.verdict = verdict])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

JudgeFails(w) ==
  LET job == jobs[w] IN
  /\ job.pc = "judge"
  /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ Goto(w, [pc |-> "finish", d |-> job.d, seen |-> job.seen, id |-> job.id, verdict |-> ErrorVerdict])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes>>

Finish(w) ==
  LET job == jobs[w]
      \* CI の完了で始めた判定は、承認しないとき、CI の結果を使わなくても印を残す。
      \* approve を取り下げる前に落ちても、配信のやり直しで判定し直せる
      marked == /\ job.d.event = "ci" /\ job.verdict.judged /\ job.verdict.result # "success"
                /\ "unmarked-ci-verdict" \notin Weaken
  IN
  /\ job.pc = "finish"
  /\ checks' = [checks EXCEPT ![job.id] =
       [@ EXCEPT !.result = job.verdict.result, !.judged = job.verdict.judged,
                !.read = job.verdict.read, !.ci = job.verdict.ci \/ marked]]
  /\ Goto(w, [job EXCEPT !.pc = "recheck"])
  /\ UNCHANGED <<safe, usesCi, ci, pr, approvals, queue, changes, faults>>

Recheck(w) ==
  LET job == jobs[w]
      moved == ~pr.open \/ pr.head # job.seen.head \/ pr.base # job.seen.base
  IN
  /\ job.pc = "recheck"
  /\ Goto(w, IF moved THEN Idle ELSE [job EXCEPT !.pc = "settle"])
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, queue, changes, faults>>

Settle(w) ==
  LET job == jobs[w] IN
  /\ job.pc = "settle"
  /\ approvals' = IF job.verdict.result = "success" THEN approvals \cup {job.d.head} ELSE {}
  /\ Goto(w, Idle)
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, queue, changes, faults>>

\* どこで落ちても、配信は SQS に戻る
Crash(w) ==
  /\ jobs[w].pc # "idle"
  /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ queue' = queue \cup {jobs[w].d}
  /\ Goto(w, Idle)
  /\ UNCHANGED <<safe, usesCi, ci, pr, checks, approvals, changes>>

---------------------------------------------------------------------------

InitWith(s, p, c) ==
  /\ safe = s
  /\ usesCi = c
  /\ ci = [x \in Commits |-> "running"]
  /\ pr = p
  /\ checks = <<>>
  /\ approvals = {}
  /\ queue = {[id |-> 0, event |-> "opened", head |-> p.head]}
  /\ jobs = [w \in Workers |-> Idle]
  /\ changes = 0
  /\ faults = 0

\* safe があらゆる組み合わせを取るので、最初の head と base は 1 つに決めても一般性を失わない
Init ==
  \E s \in SUBSET (Commits \X Bases), d \in BOOLEAN, u \in CiModes :
    InitWith(s, [head |-> CHOOSE c \in Commits : TRUE, base |-> CHOOSE b \in Bases : TRUE,
                 human |-> FALSE, draft |-> d, open |-> TRUE], u)

Environment ==
  \/ \E c \in Commits : Push(c)
  \/ \E b \in Bases : Retarget(b)
  \/ \E c \in Commits : CiRerun(c) \/ \E r \in {"ok", "bad"} : CiFinish(c, r)
  \/ Label \/ Unlabel \/ ToDraft \/ ToReady \/ Close \/ Reopen \/ Rerequest

Gate(w) ==
  \/ \E d \in queue, duplicated \in BOOLEAN : Take(w, d, duplicated)
  \/ Load(w) \/ List(w) \/ Start(w) \/ Labels(w) \/ Judge(w) \/ JudgeFails(w)
  \/ ReadCi(w)
  \/ Finish(w) \/ Recheck(w) \/ Settle(w) \/ Crash(w)

Next == Environment \/ \E w \in Workers : Gate(w)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
\* 不変条件

Quiet == (\A d \in queue : d.event = "closed") /\ \A w \in Workers : jobs[w].pc = "idle"

\* いつでも: マージできる状態の PR で check が通っているなら、
\* そのコミット自身の差分を読んで、承認してよいと判定している
PassingWasJudged ==
  pr.open /\ ~pr.draft /\ Passing =>
    LET check == checks[Latest(pr.head)]
    IN check.read = pr.head /\ <<pr.head, check.base>> \in safe /\ (usesCi => check.ci)

\* 配信を処理し終えたら: check が通っているのは、今の PR を承認してよいときだけ
PassingIsCurrent ==
  Quiet /\ pr.open /\ ~pr.draft /\ Passing => ApprovableNow

\* 配信を処理し終えたら: gate の approve が残っているのは、今の PR を承認してよいときだけ
ApprovalIsCurrent ==
  Quiet /\ pr.open /\ approvals # {} => ~pr.draft /\ ApprovableNow

\* 配信を処理し終えたら: head の check run は閉じているか、走っている CI を待っている
NeverStuck ==
  Quiet /\ pr.open =>
    /\ Latest(pr.head) # 0
    /\ checks[Latest(pr.head)].result = None => usesCi /\ ci[pr.head] = "running"

=============================================================================
