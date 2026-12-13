#!/usr/bin/env python3
"""Mutation test for the guards: does every rule have a test that catches it?

Each mutant weakens (or breaks) one rule in lib/tope/guard.ak or
lib/tope/deposit.ak. For each, the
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

LIB = Path(__file__).resolve().parent.parent / "lib" / "tope"
GUARD = LIB / "guard.ak"
DEPOSIT = LIB / "deposit.ak"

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


# The deposit guard's rules (lib/tope/deposit.ak).
DEPOSIT_MUTANTS = [
    ("anyone may deposit",
     "  list.any(depositors, fn(key) { list.has(signatories, key) })", "  True"),
    ("every depositor must sign, not one",
     "  list.any(depositors, fn(key) { list.has(signatories, key) })",
     "  list.all(depositors, fn(key) { list.has(signatories, key) })"),
    ("any signature at all is enough",
     "  list.any(depositors, fn(key) { list.has(signatories, key) })",
     "  !list.is_empty(signatories) || list.any(depositors, fn(key) { list.has(signatories, key) })"),
    ("an empty depositor list accepted",
     "  !list.is_empty(depositors)", "  True"),
]


def run_tests(module: str = "tope/guard") -> tuple[str, int, int]:
    proc = subprocess.run(
        ["aiken", "check", "-m", module],
        cwd=LIB.parent.parent,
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


def mutate(path: Path, module: str, mutants: list, first_id: int) -> list | None:
    """Run every mutant of one file; None when its baseline does not pass."""
    original = path.read_text()

    def restore(*_):
        path.write_text(original)
        sys.exit(130)

    signal.signal(signal.SIGINT, restore)
    signal.signal(signal.SIGTERM, restore)

    baseline, passed, failed = run_tests(module)
    if baseline != "survived" or failed:
        print(f"baseline must pass first ({module}): {baseline}, {passed} passed, {failed} failed")
        return None
    print(f"baseline: {passed} tests of {module} pass\n")

    results = []
    try:
        for i, (label, find, replace) in enumerate(mutants, first_id):
            if original.count(find) != 1:
                results.append((i, label, "not-applied", 0, 0))
                print(f"M{i:02d} NOT APPLIED  {label}")
                continue
            path.write_text(original.replace(find, replace))
            outcome, p, f = run_tests(module)
            results.append((i, label, outcome, p, f))
            print(f"M{i:02d} {outcome.upper():13} {label}  ({f} failing)")
    finally:
        path.write_text(original)
    print()
    return results


def main() -> int:
    guard = mutate(GUARD, "tope/guard", MUTANTS, 1)
    deposit = mutate(DEPOSIT, "tope/deposit", DEPOSIT_MUTANTS, len(MUTANTS) + 1)
    if guard is None or deposit is None:
        return 1
    results = guard + deposit
    total = len(MUTANTS) + len(DEPOSIT_MUTANTS)
    killed = sum(1 for r in results if r[2] == "killed")
    print(f"{killed} of {total} mutants killed")
    report = Path(__file__).resolve().parent.parent / "build" / "mutants.json"
    report.parent.mkdir(exist_ok=True)
    report.write_text(json.dumps(
        [{"id": f"M{i:02d}", "mutant": l, "outcome": o, "failing_tests": f} for i, l, o, _, f in results],
        indent=2,
    ))
    return 0 if killed == total else 1


if __name__ == "__main__":
    sys.exit(main())
