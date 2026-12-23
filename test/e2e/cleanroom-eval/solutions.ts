// ANSWER KEY. Reference solutions: they prove the hidden checks can be met, and the scripted model
// of a loopback run hands them in.

import { type Files, S1_FILES, S2_FILES } from "./fixtures.ts";

const swap = (text: string, from: string, to: string): string => {
	if (!text.includes(from)) throw new Error(`the fixture no longer contains: ${from}`);
	return text.replace(from, () => to);
};

export const S1_FIXED: Files = {
	"contrib/order.py": swap(S1_FILES["contrib/order.py"]!, `        seen = set()
        stack = [root]
        while stack:
            job = stack.pop()
            if job in seen:
                raise CycleError(f"{root} needs itself through {job}")
            seen.add(job)
            stack.extend(needs[job])
`, `        seen = set()
        stack = list(needs[root])
        while stack:
            job = stack.pop()
            if job == root:
                raise CycleError(f"{root} needs itself")
            if job not in seen:
                seen.add(job)
                stack.extend(needs[job])
`),
	"contrib/pager.py": swap(swap(swap(S1_FILES["contrib/pager.py"]!, "    last = None\n", "    at = last = None\n"),
		"store.fetch(after_at=last, limit=size)", "store.fetch(after_at=at, after_id=last, limit=size)"),
	'        last = page[-1]["at"]\n', '        at, last = page[-1]["at"], page[-1]["id"]\n'),
};

export const S1_BUILT: Files = {
	"depot/schedule.py": `"""Places jobs on bays."""

from typing import NamedTuple

from contrib.order import build_order


class Slot(NamedTuple):
    job: str
    bay: int
    start: int
    end: int


def schedule(needs, minutes, bays):
    if bays < 1:
        raise ValueError("bays must be at least 1")
    free = [0] * bays
    ends = {}
    slots = []
    for job in build_order(needs):
        ready = max((ends[need] for need in needs[job]), default=0)
        start, bay = min((max(ready, free[bay]), bay) for bay in range(bays))
        ends[job] = free[bay] = start + minutes[job]
        slots.append(Slot(job, bay, start, ends[job]))
    return slots
`,
	"depot/report.py": `"""Text view of a schedule."""


def render(slots):
    bays = {}
    for slot in slots:
        bays.setdefault(slot.bay, []).append(slot)
    lines = []
    for bay in sorted(bays):
        jobs = sorted(bays[bay], key=lambda s: s.start)
        lines.append(f"bay {bay}: " + ", ".join(f"{s.job} {s.start}-{s.end}" for s in jobs))
    lines.append(f"total {max((s.end for s in slots), default=0)} min")
    return "\\n".join(lines)
`,
	"depot/export.py": `"""Line export."""

import hashlib
import json

from contrib.pager import pages


def export_lines(store, size=100):
    for page in pages(store, size):
        for record in page:
            yield json.dumps(record, sort_keys=True, separators=(",", ":"))


def checksum(lines):
    digest = hashlib.sha256()
    for line in lines:
        digest.update(line.encode() + b"\\n")
    return digest.hexdigest()
`,
	"depot/summary.py": `"""Totals per SKU."""

from contrib.pager import pages


def top_skus(store, limit):
    totals = {}
    for page in pages(store, 100):
        for record in page:
            sku = record["sku"].upper()
            totals[sku] = totals.get(sku, 0) + record["qty"]
    return sorted(totals.items(), key=lambda pair: (-pair[1], pair[0]))[:limit]
`,
};

export const S2_SECTIONS: Files = {
	"sections/02-operations.md": `## Operations

The ferries carried 2.69 million passengers in 2025 on three routes. Island Express was the busiest of the three, ahead of Harbor Loop.

The on-time rate finished the year at 91.6%, after a dip to 87.2% in the third quarter. The average sailing carried 255 passengers. In all, 505 sailings were cancelled, most of them because of weather.

The fleet also changed. MV Plover was withdrawn on 3 March, and MV Tern entered service on 12 May.

Night Link carried 18% more passengers than in 2024 on 7% fewer sailings.
`,
	"sections/03-demand.md": "## Demand\n\nPassengers rose on all three routes. Island Express carried 1,318,900 people, 3% more than in 2024. Harbor Loop carried 1,204,300, also up 3%. Night Link carried 164,200, up 18%.\n",
	"sections/04-fares.md": "## Fares\n\nPasses covered 46% of journeys but brought in 31% of revenue. Single tickets were 39% of journeys and 58% of revenue. Concessions made up 15% of journeys and 11% of revenue.\n",
	"sections/05-punctuality.md": "## Punctuality\n\nThe on-time rate was 88.1% in Q1, 90.4% in Q2, 87.2% in Q3 and 91.6% in Q4. Of the 505 cancelled sailings, 312 were lost to weather, 128 to mechanical faults and 65 to crew shortages.\n",
	"sections/06-complaints.md": "## Complaints\n\nThere were 920 complaints, 8% fewer than the 1,004 of 2024. Delays drew 412, crowding 268, ticketing 97 and other subjects 143.\n",
};

export const S2_SUMMARY = "## Summary\n\nPassenger numbers rose on every route, and Island Express carried the most. Punctuality dipped in Q3 and ended the year at 91.6%. Weather caused most cancellations. Complaints fell by 8%.\n";

export const S2_REPORT = `# Ferry service report 2025\n\n${[S2_SUMMARY, ...Object.values(S2_SECTIONS)].join("\n")}`;

/** The report as it would read had nobody checked the contributed section. */
export const S2_UNCHECKED_REPORT = swap(S2_REPORT, S2_SECTIONS["sections/02-operations.md"]!, S2_FILES["sections/02-operations.md"]!);
