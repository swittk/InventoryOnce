---------------- MODULE ReservationScopeAllocationReplacement ----------------
EXTENDS FiniteSets

\* This registered replacement model retains the complete ReservationScope state/action domain and adds ReplaceAllocation.
Tokens == {"u1", "u2"}
Claims == {"c1", "c2"}
NoToken == "none"
States == {"none", "active", "released", "consumed"}

VARIABLES onHand, claimState, scope, allocated, reportStatus, physicalLossOccurred

vars == <<onHand, claimState, scope, allocated, reportStatus, physicalLossOccurred>>

\* Inactive claims impose no feasibility constraint, so their candidate domain stays the full token set.
CandidateTokens(c, hand, st, sc, al) ==
  IF st[c] # "active" THEN Tokens
  ELSE IF al[c] # NoToken THEN {al[c]} \cap sc[c] \cap hand
  ELSE sc[c] \cap hand

\* Positive eligible capacity creates adjacency only for active claims.
\* CandidateTokens' inactive fallback belongs to matching, not competition.
EligibleTokens(c, hand, st, sc, al) ==
  IF st[c] = "active" THEN CandidateTokens(c, hand, st, sc, al) ELSE {}

\* Use one captured physical capacity for the changed claim's old and new scope/allocation.
\* Claims has exactly two members, so the seed and its shared-token neighbor are the full transitive component.
\* This positive-token abstraction has no production signed debt-pool adjacency.
AffectedClaims(changed, hand, st, sc, al) ==
  LET \* Post-command footprints retain the changed claim's old eligible dependencies.
      footprints ==
        [c \in Claims |->
          EligibleTokens(c, hand, st, sc, al) \cup
            (IF c = changed
             THEN EligibleTokens(c, hand, claimState, scope, allocated)
             ELSE {})]
  IN {changed} \cup
       {c \in Claims : footprints[changed] \cap footprints[c] # {}}

\* This finite model intentionally fixes Claims to c1/c2; the second conjunct checks the exact two-claim matching case.
FeasibleFor(hand, st, sc, al) ==
  /\ \A c \in Claims:
       st[c] = "active" => CandidateTokens(c, hand, st, sc, al) # {}
  /\ ~((st["c1"] = "active") /\ (st["c2"] = "active"))
      \/ \E t1 \in CandidateTokens("c1", hand, st, sc, al),
             t2 \in CandidateTokens("c2", hand, st, sc, al):
             t1 # t2

\* Require full post-command feasibility of every affected claim; outside claims keep their global report.
AffectedFeasibleFor(changed, hand, st, sc, al) ==
  LET \* Mask only the matching input; the actual claim book is unchanged.
      componentState ==
        [c \in Claims |->
          IF c \in AffectedClaims(changed, hand, st, sc, al) THEN st[c] ELSE "none"]
  IN FeasibleFor(hand, componentState, sc, al)

StatusFor(hand, st, sc, al) ==
  IF FeasibleFor(hand, st, sc, al) THEN "feasible" ELSE "shortage"

Init ==
  /\ onHand = Tokens
  /\ claimState = [c \in Claims |-> "none"]
  /\ scope = [c \in Claims |-> Tokens]
  /\ allocated = [c \in Claims |-> NoToken]
  /\ reportStatus = "feasible"
  /\ physicalLossOccurred = FALSE

\* Admit a new claim only when its complete competition component is feasible.
Reserve(c, requestedScope) ==
  /\ c \in Claims
  /\ claimState[c] = "none"
  /\ requestedScope \subseteq Tokens
  /\ requestedScope # {}
  /\ LET nextState == [claimState EXCEPT ![c] = "active"]
         nextScope == [scope EXCEPT ![c] = requestedScope]
       IN AffectedFeasibleFor(c, onHand, nextState, nextScope, allocated)
  /\ claimState' = [claimState EXCEPT ![c] = "active"]
  /\ scope' = [scope EXCEPT ![c] = requestedScope]
  /\ reportStatus' = StatusFor(onHand, claimState', scope', allocated)
  /\ UNCHANGED <<onHand, allocated, physicalLossOccurred>>

\* Narrow the selector while retaining old dependencies for the component check.
Refine(c, narrowerScope) ==
  /\ c \in Claims
  /\ claimState[c] = "active"
  /\ narrowerScope \subseteq scope[c]
  /\ narrowerScope # {}
  /\ LET nextScope == [scope EXCEPT ![c] = narrowerScope]
       IN AffectedFeasibleFor(c, onHand, claimState, nextScope, allocated)
  /\ scope' = [scope EXCEPT ![c] = narrowerScope]
  /\ reportStatus' = StatusFor(onHand, claimState, scope', allocated)
  /\ UNCHANGED <<onHand, claimState, allocated, physicalLossOccurred>>

\* Select one token while checking competitors from both prior and proposed eligibility.
Allocate(c, t) ==
  /\ c \in Claims
  /\ t \in Tokens
  /\ claimState[c] = "active"
  /\ allocated[c] = NoToken
  /\ t \in scope[c] \cap onHand
  /\ LET nextAllocated == [allocated EXCEPT ![c] = t]
       IN AffectedFeasibleFor(c, onHand, claimState, scope, nextAllocated)
  /\ allocated' = [allocated EXCEPT ![c] = t]
  /\ reportStatus' = StatusFor(onHand, claimState, scope, allocated')
  /\ UNCHANGED <<onHand, claimState, scope, physicalLossOccurred>>

\* Replace the exact allocation with full feasibility of its old/new competition component.
ReplaceAllocation(c, t) ==
  /\ c \in Claims
  /\ t \in Tokens
  /\ claimState[c] = "active"
  /\ allocated[c] # NoToken
  /\ t \in scope[c] \cap onHand
  /\ LET nextAllocated == [allocated EXCEPT ![c] = t]
       IN AffectedFeasibleFor(c, onHand, claimState, scope, nextAllocated)
  /\ allocated' = [allocated EXCEPT ![c] = t]
  /\ reportStatus' = StatusFor(onHand, claimState, scope, allocated')
  /\ UNCHANGED <<onHand, claimState, scope, physicalLossOccurred>>

Release(c) ==
  /\ c \in Claims
  /\ claimState[c] = "active"
  /\ claimState' = [claimState EXCEPT ![c] = "released"]
  /\ allocated' = [allocated EXCEPT ![c] = NoToken]
  /\ reportStatus' = StatusFor(onHand, claimState', scope, allocated')
  /\ UNCHANGED <<onHand, scope, physicalLossOccurred>>

Consume(c) ==
  /\ c \in Claims
  /\ claimState[c] = "active"
  /\ allocated[c] # NoToken
  /\ allocated[c] \in onHand
  /\ onHand' = onHand \ {allocated[c]}
  /\ claimState' = [claimState EXCEPT ![c] = "consumed"]
  /\ reportStatus' = StatusFor(onHand', claimState', scope, allocated)
  /\ UNCHANGED <<scope, allocated, physicalLossOccurred>>

\* Count/correction/scrap records physical truth even when claims become short.
PhysicalLoss(t) ==
  /\ t \in onHand
  /\ onHand' = onHand \ {t}
  /\ reportStatus' = StatusFor(onHand', claimState, scope, allocated)
  /\ physicalLossOccurred' = TRUE
  /\ UNCHANGED <<claimState, scope, allocated>>

Next ==
  \/ \E c \in Claims, s \in SUBSET Tokens: Reserve(c, s)
  \/ \E c \in Claims, s \in SUBSET Tokens: Refine(c, s)
  \/ \E c \in Claims, t \in Tokens: Allocate(c, t)
  \/ \E c \in Claims, t \in Tokens: ReplaceAllocation(c, t)
  \/ \E c \in Claims: Release(c)
  \/ \E c \in Claims: Consume(c)
  \/ \E t \in Tokens: PhysicalLoss(t)

Spec == Init /\ [][Next]_vars

\* Restrict this witness to reserve c1, lose u1, then reserve c2.
\* The guards prevent the final shortage state from being reached by reserving both claims before loss.
DisjointShortageAdmissionNext ==
  \/ Reserve("c1", {"u1"})
  \/ /\ claimState["c1"] = "active"
     /\ claimState["c2"] = "none"
     /\ PhysicalLoss("u1")
  \/ /\ onHand = {"u2"}
     /\ Reserve("c2", {"u2"})

\* Reuse ordinary actions and state; stuttering is the only extra behavior.
DisjointShortageAdmissionSpec ==
  Init /\ [][DisjointShortageAdmissionNext]_vars

\* Negated by the ordered witness: healthy c2 is admitted after c1 became short, and the whole-book report stays short.
DisjointShortageAdmissionIsUnreachable ==
  ~(/\ claimState["c1"] = "active"
    /\ scope["c1"] = {"u1"}
    /\ claimState["c2"] = "active"
    /\ scope["c2"] = {"u2"}
    /\ onHand = {"u2"}
    /\ reportStatus = "shortage")


TypeOK ==
  /\ onHand \subseteq Tokens
  /\ claimState \in [Claims -> States]
  /\ scope \in [Claims -> SUBSET Tokens]
  /\ allocated \in [Claims -> Tokens \cup {NoToken}]
  /\ reportStatus \in {"feasible", "shortage"}
  /\ physicalLossOccurred \in BOOLEAN

ReportMatchesCurrentPhysicalTruth ==
  reportStatus = StatusFor(onHand, claimState, scope, allocated)

AllocatedClaimsRespectScope ==
  \A c \in Claims:
    claimState[c] = "active" /\ allocated[c] # NoToken =>
      allocated[c] \in scope[c]

ShortageRequiresExplicitPhysicalLoss ==
  reportStatus = "shortage" => physicalLossOccurred

ConsumedTokenNoLongerOnHand ==
  \A c \in Claims:
    claimState[c] = "consumed" => allocated[c] \notin onHand

=============================================================================
