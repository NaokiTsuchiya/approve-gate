------------------------------ MODULE Unbounded ------------------------------
(***************************************************************************)
(* 変更と失敗の回数に上限を置かずに、ApproveGate の不変条件を調べる。          *)
(* この先の動きと不変条件に関わらない違いを Same でまとめると、状態は有限になる。 *)
(* gate が読む値を増やしたら Same にも足すこと。足さないと反例を見逃す。        *)
(***************************************************************************)
EXTENDS ApproveGate

\* 重複配信があるので、同じ中身の配信は 1 件でも 2 件でも同じ
SameDelivery(d) == <<Rerun(d.event), d.head>>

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
    [] job.pc = "finish" -> <<"finish", d, job.seen.base, job.verdict>>
    [] job.pc = "recheck" -> <<"recheck", d, job.seen.base, job.verdict.result>>
    [] job.pc = "settle" -> <<"settle", d, job.verdict.result>>

\* gate も required check も、コミットの最新の check run しか見ない
SameCheck(c) ==
  LET i == Latest(c) IN
  IF i = 0 THEN <<>>
  ELSE IF checks[i].result = None \/ checks[i].judged
  THEN <<checks[i].result, checks[i].judged, checks[i].base,
         IF checks[i].result = "success" THEN checks[i].read ELSE None>>
  ELSE <<"unjudged", checks[i].result>>

Same ==
  <<safe, pr, approvals # {},
    [c \in Commits |-> SameCheck(c)],
    {SameDelivery(d) : d \in {e \in queue : e.event # "closed"}},
    [w \in Workers |-> SameJob(jobs[w])]>>

\* コミットどうし、base どうしは入れ替えても同じなので、safe は 7 通りで足りる
Kinds ==
  LET c == CHOOSE x \in Commits : TRUE
      b == CHOOSE x \in Bases : TRUE
      d == CHOOSE x \in Commits : x # c
      a == CHOOSE x \in Bases : x # b
  IN {{}, {<<c, b>>}, {<<c, b>>, <<c, a>>}, {<<c, b>>, <<d, b>>}, {<<c, b>>, <<d, a>>},
      {<<c, b>>, <<c, a>>, <<d, b>>}, Commits \X Bases}

UnboundedInit ==
  \E s \in Kinds, h \in Commits, b \in Bases, d \in BOOLEAN :
    InitWith(s, [head |-> h, base |-> b, human |-> FALSE, draft |-> d, open |-> TRUE])

ASSUME Cardinality(Commits) = 2 /\ Cardinality(Bases) = 2 /\ Cardinality(Workers) = 1

=============================================================================
