#!/usr/bin/env python3
"""Mutation test for the guard: does every rule have a test that catches it?

Each mutant weakens (or breaks) one rule in lib/tope/guard.ak. For each, the
script rewrites the file, runs the guard's tests, and restores the file. A
mutant is *killed* when at least one test fails; a mutant that survives is a
rule no test pins down. Exit status 1 if any mutant survives or fails to
compile.

    python3 scripts/mutate.py            # from on-chain/
    just -f on-chain/Justfile mutate     # from the project root
"""

import json
import re
import signal
import subprocess
import sys
from pathlib import Path

GUARD = Path(__file__).resolve().parent.parent / "lib" / "tope" / "guard.ak"

# (what the mutant does, exact text to replace, replacement)
MUTANTS = [
    ("kill switch ignored: frozen lets the agent through",
     "  if control.frozen {\n    humans_signed\n", "  if control.frozen {\n    True\n"),
    ("approvals always count: anything passes",
     "    } || humans_signed\n", "    } || True\n"),
    ("allowance off by one ADA-unit",
     "Some(max) -> quantity <= max", "Some(max) -> quantity <= max + 1"),
    ("allowance doubled",
     "Some(max) -> quantity <= max", "Some(max) -> quantity <= max * 2"),
    ("an asset with no allowance moves freely",
     "None -> False", "None -> True"),
    ("the payee list is ignored",
     "            list.has(payees, credential),\n", "            True,\n"),
    ("a signer may receive anything (agent routes funds to itself)",
     "          quantity <= assets.quantity_of(spent, policy, name)",
     "          quantity >= 0"),
    ("signers' change unchecked",
     "      destinations_ok && list.all(", "      destinations_ok || list.all("),
    ("an empty payee list blocks every payee",
     "    [] -> True\n", "    [] -> False\n"),
    ("wallet change refused",
     "            credential == wallet,\n", "            False,\n"),
    ("outflow sign flipped",
     "  assets.merge(input, assets.negate(output))",
     "  assets.merge(output, assets.negate(input))"),
    ("quorum lowered by one",
     "  signed >= quorum\n", "  signed >= quorum - 1\n"),
    ("repeated approver signatures count twice",
     "  let signed = list.unique(approvers)\n", "  let signed = approvers\n"),
    ("a zero quorum accepted",
     "    quorum > 0,\n", "    quorum >= 0,\n"),
    ("an unreachable quorum accepted",
     "    quorum <= distinct_approvers,\n", "    True,\n"),
    ("a negative allowance accepted",
     "    list.all(allowances, fn(a) { a.max >= 0 }),\n", "    True,\n"),
    ("duplicate allowances for one asset accepted",
     "    list.length(list.unique(classes)) == list.length(classes),\n", "    True,\n"),
    ("payee list skipped when within allowance",
     "      to_payees_only(self, wallet, payees),\n", "      True,\n"),
    ("allowances skipped",
     "      within_allowances(\n        net_outflow(self, wallet, wallet_token_name),\n        allowances,\n      ),\n",
     "      True,\n"),
]


def run_tests() -> tuple[str, int, int]:
    proc = subprocess.run(
        ["aiken", "check", "-m", "tope/guard"],
        cwd=GUARD.parent.parent.parent,
        capture_output=True,
        text=True,
    )
    out = proc.stdout + proc.stderr
    # The first "summary" block is the run's total.
    m = re.search(r'"summary":\s*\{\s*"total":\s*\d+,\s*"passed":\s*(\d+),\s*"failed":\s*(\d+)', out)
    passed, failed = (int(m.group(1)), int(m.group(2))) if m else (0, 0)
    if passed + failed == 0:
        return "compile-error", 0, 0
    return ("killed" if failed > 0 else "survived"), passed, failed


def main() -> int:
    original = GUARD.read_text()

    def restore(*_):
        GUARD.write_text(original)
        sys.exit(130)

    signal.signal(signal.SIGINT, restore)
    signal.signal(signal.SIGTERM, restore)

    baseline, passed, failed = run_tests()
    if baseline != "survived" or failed:
        print(f"baseline must pass first: {baseline}, {passed} passed, {failed} failed")
        return 1
    print(f"baseline: {passed} guard tests pass\n")

    results = []
    try:
        for i, (label, find, replace) in enumerate(MUTANTS, 1):
            if original.count(find) != 1:
                results.append((i, label, "not-applied", 0, 0))
                print(f"M{i:02d} NOT APPLIED  {label}")
                continue
            GUARD.write_text(original.replace(find, replace))
            outcome, p, f = run_tests()
            results.append((i, label, outcome, p, f))
            print(f"M{i:02d} {outcome.upper():13} {label}  ({f} failing)")
    finally:
        GUARD.write_text(original)

    killed = sum(1 for r in results if r[2] == "killed")
    print(f"\n{killed} of {len(MUTANTS)} mutants killed")
    report = Path(__file__).resolve().parent.parent / "build" / "mutants.json"
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps(
        [{"id": f"M{i:02d}", "mutant": l, "outcome": o, "failing_tests": f} for i, l, o, _, f in results],
        indent=2,
    ))
    return 0 if killed == len(MUTANTS) else 1


if __name__ == "__main__":
    sys.exit(main())
