----------------------------- MODULE Conformance -----------------------------
(***************************************************************************)
(* 実装（src/）を動かした記録が、ApproveGate の仕様で起こりうる動きかを照合する。 *)
(* 記録は formal/traces.ts が Traces.tla に書く。                             *)
(* 記録の次の 1 手を仕様が許さなければ、TLC はデッドロックとして報告する。        *)
(***************************************************************************)
EXTENDS ApproveGate, Traces

VARIABLES trace, at

W == CHOOSE w \in Workers : TRUE

Act(step) ==
  CASE step.act = "push" -> Push(step.arg)
    [] step.act = "retarget" -> Retarget(step.arg)
    [] step.act = "label" -> Label
    [] step.act = "unlabel" -> Unlabel
    [] step.act = "to-draft" -> ToDraft
    [] step.act = "to-ready" -> ToReady
    [] step.act = "close" -> Close
    [] step.act = "reopen" -> Reopen
    [] step.act = "rerequest" -> Rerequest
    [] step.act = "take" -> \E d \in queue : d.id = step.arg /\ Take(W, d, FALSE)
    [] step.act = "take-duplicated" -> \E d \in queue : d.id = step.arg /\ Take(W, d, TRUE)
    [] step.act = "load" -> Load(W)
    [] step.act = "list" -> List(W)
    [] step.act = "start" -> Start(W)
    [] step.act = "labels" -> Labels(W)
    [] step.act = "judge" -> Judge(W)
    [] step.act = "ci" -> ReadCi(W)
    [] step.act = "ci-ok" -> CiFinish(step.arg, "ok")
    [] step.act = "ci-bad" -> CiFinish(step.arg, "bad")
    [] step.act = "ci-rerun" -> CiRerun(step.arg)
    [] step.act = "judge-fails" -> JudgeFails(W)
    [] step.act = "finish" -> Finish(W)
    [] step.act = "recheck" -> Recheck(W)
    [] step.act = "settle" -> Settle(W)
    [] step.act = "crash" -> Crash(W)
    [] step.act = "quiet" -> Quiet /\ UNCHANGED vars

Seen(check) == [head |-> check.head, base |-> check.base, result |-> check.result, judged |-> check.judged,
                ci |-> check.ci]

ConformanceInit ==
  /\ trace \in DOMAIN Traces
  /\ at = 0
  /\ InitWith(Traces[trace].safe, Traces[trace].pr, Traces[trace].usesCi)

ConformanceNext ==
  \/ /\ at < Len(Traces[trace].steps)
     /\ LET step == Traces[trace].steps[at + 1] IN
        /\ Act(step)
        /\ [i \in DOMAIN checks' |-> Seen(checks'[i])] = step.checks
        /\ approvals' = step.approvals
     /\ at' = at + 1
     /\ UNCHANGED trace
  \/ /\ at = Len(Traces[trace].steps)
     /\ UNCHANGED <<vars, trace, at>>

=============================================================================
