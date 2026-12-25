------------------------------ MODULE Unbounded ------------------------------
(***************************************************************************)
(* 変更と失敗の回数に上限を置かずに、ApproveGate の不変条件を調べる。          *)
(* この先の動きと不変条件に関わらない違いを Same でまとめると、状態は有限になる。 *)
(* gate が読む値を増やしたら Same にも足すこと。足さないと反例を見逃す。        *)
(***************************************************************************)
EXTENDS ApproveGate

\* 重複配信があるので、同じ中身の配信は 1 件でも 2 件でも同じ
SameDelivery(d) == <<Rerun(d.event), d.event = "ci", d.head>>

SameJob(job) ==
  LET d == SameDelivery(job.d) IN
  CASE job.pc = "idle" -> <<"idle">>
    [] job.pc = "load" -> <<"load", d>>
    [] job.pc = "list" ->
         IF job.seen.open /\ job.seen.head = job.d.head
         THEN <<"list", d, job.seen.base, job.seen.human, job.seen.draft>>
         ELSE <<"list", d>>
    [] job.pc = "start" -> <<"start", d, job.seen.base, job.seen.human, job.seen.draft>>
    [] job.pc = "labels" -> <<"labels", d, job.seen.base, job.seen.human>>
    [] job.pc = "judge" -> <<"judge", d, job.seen.base, job.human>>
    [] job.pc = "ci" -> <<"ci", d, job.seen.base, job.verdict>>
    [] job.pc = "finish" -> <<"finish", d, job.seen.base, job.verdict>>
    [] job.pc = "recheck" -> <<"recheck", d, job.seen.base, job.verdict.result>>
    [] job.pc = "settle" -> <<"settle", d, job.verdict.result>>

\* gate も required check も、コミットの最新の check run しか見ない
SameCheck(c) ==
  LET i == Latest(c) IN
  IF i = 0 THEN <<>>
  ELSE IF checks[i].result = None \/ checks[i].judged
  THEN <<checks[i].result, checks[i].judged, checks[i].base, checks[i].ci,
         IF checks[i].result = "success" THEN checks[i].read ELSE None>>
  ELSE <<"unjudged", checks[i].result>>

\* どの base にも承認できないコミットでは、終わった CI の結果は判定を変えない
SameCi(c) ==
  IF ci[c] = "bad" /\ \A b \in Bases : <<c, b>> \notin safe THEN "ok" ELSE ci[c]

Same ==
  <<safe, usesCi, [c \in Commits |-> SameCi(c)], pr, approvals # {},
    [c \in Commits |-> SameCheck(c)],
    {SameDelivery(d) : d \in {e \in queue : e.event # "closed"}},
    [w \in Workers |-> SameJob(jobs[w])]>>

\* コミットどうし、base どうしは入れ替えても同じなので、safe は 7 通りで足りる（base が 1 つなら 3 通り）
Kinds ==
  IF Cardinality(Bases) = 1
  THEN {{}, {CHOOSE x \in Commits \X Bases : TRUE}, Commits \X Bases}
  ELSE
  LET c == CHOOSE x \in Commits : TRUE
      b == CHOOSE x \in Bases : TRUE
      d == CHOOSE x \in Commits : x # c
      a == CHOOSE x \in Bases : x # b
  IN {{}, {<<c, b>>}, {<<c, b>>, <<c, a>>}, {<<c, b>>, <<d, b>>}, {<<c, b>>, <<d, a>>},
      {<<c, b>>, <<c, a>>, <<d, b>>}, Commits \X Bases}

UnboundedInit ==
  \E s \in Kinds, h \in Commits, b \in Bases, d \in BOOLEAN, u \in CiModes :
    InitWith(s, [head |-> h, base |-> b, human |-> FALSE, draft |-> d, open |-> TRUE], u)

\* 次の手が環境（PR・CI・配信）の動きと順序を入れ替えられ、落ちても 1 つ前の手で落ちたのと同じになるところ。
\* 間に何も挟まずに進めてよい。draft の finish は、直前に check run を作っているので含めない
Private(job) ==
  job.pc \in {"load", "list", "start", "settle"} \/ (job.pc = "finish" /\ ~job.seen.draft)

UnboundedNext ==
  \E w \in Workers :
    IF Private(jobs[w])
    THEN Load(w) \/ List(w) \/ Start(w) \/ Finish(w) \/ Settle(w)
    ELSE Next

ASSUME Cardinality(Commits) = 2 /\ Cardinality(Bases) \in {1, 2} /\ Cardinality(Workers) = 1

=============================================================================
