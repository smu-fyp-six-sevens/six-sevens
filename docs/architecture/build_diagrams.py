"""Generates docs/architecture/six-sevens-architecture.drawio, one page per diagram. Edit here, then run from the repo
root:  python docs/architecture/build_diagrams.py docs/architecture/six-sevens-architecture.drawio

No titles (each slide carries its own). Boxes sit on the 10 px grid and every arrow is pinned to points on its boxes'
edges; the build stops if one isn't. Logos come from docs/architecture/icons/ (git-ignored) and are embedded in the
.drawio, so the file opens anywhere.
"""

import base64
import sys
from pathlib import Path
from xml.sax.saxutils import quoteattr

OUT = Path(sys.argv[1])
ICONS = Path(__file__).parent / "icons"

KIND = {  # fill, stroke, extra style
    "user": ("#f5f5f5", "#666666", ""),
    "edge": ("#e1d5e7", "#9673a6", ""),
    "service": ("#dae8fc", "#6c8ebf", ""),
    "worker": ("#fff2cc", "#d6b656", ""),
    "bus": ("#ffe6cc", "#d79b00", ""),
    "data": ("#d5e8d4", "#82b366", ""),
    "external": ("#f5f5f5", "#666666", "dashed=1;"),
    "gcp": ("#ffffff", "#4285F4", ""),
    "ops": ("#f8cecc", "#b85450", ""),
    "code": ("#ffffff", "#333333", ""),
    "noai": ("#f5f5f5", "#666666", ""),
    "officer": ("#ffe6cc", "#d79b00", ""),
    "fail": ("#f8cecc", "#b85450", ""),
    "pass": ("#d5e8d4", "#82b366", ""),
}
BOX = "rounded=1;whiteSpace=wrap;html=1;arcSize=8;strokeWidth=2;fillColor={};strokeColor={};verticalAlign=middle;{}"
EVENT = "rounded=1;whiteSpace=wrap;html=1;arcSize=50;strokeWidth=2;fillColor=#e1d5e7;strokeColor=#9673a6;"
BAR = "rounded=1;whiteSpace=wrap;html=1;arcSize=30;strokeWidth=2;fillColor=#ffffff;strokeColor=#333333;"
GROUP = ("rounded=1;whiteSpace=wrap;html=1;arcSize=4;fillColor=none;dashed=1;strokeColor=#999999;verticalAlign=top;"
         "align=left;spacingLeft=10;spacingTop=2;fontStyle=1;fontColor=#555555;")
REGION = "rounded=0;whiteSpace=wrap;html=1;fillColor={};strokeColor=#4285F4;verticalAlign=top;align=left;spacingLeft=10;spacingTop=2;fontStyle=1;"
EDGE = "edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;endSize=7;strokeWidth=1.5;labelBackgroundColor=#ffffff;jumpStyle=gap;"
LEFT = "align=left;verticalAlign=top;spacingLeft=14;spacingTop=10;"
CARD = "verticalAlign=bottom;spacingBottom=12;"  # label under an icon centred at the top


def image_uri(name: str) -> str:
    for ext, mime in (("svg", "svg+xml"), ("png", "png")):
        path = ICONS / f"{name}.{ext}"
        if path.exists():
            return f"data:image/{mime},{base64.b64encode(path.read_bytes()).decode()}"
    raise FileNotFoundError(f"no icon {name} in {ICONS}")


class Page:
    def __init__(self, name: str, width: int, height: int, title_px: int = 16, detail_px: int = 13, tag_px: int = 11):
        self.name, self.width, self.height = name, width, height
        self.title_px, self.detail_px, self.tag_px = title_px, detail_px, tag_px
        self.cells: list[str] = []
        self.geo: dict[str, tuple[int, int, int, int]] = {}
        self.n = 1

    def _cell(self, value, style, x, y, w, h):
        self.n += 1
        cid = f"{self.name.split()[0]}-{self.n}"
        self.cells.append(
            f'<mxCell id="{cid}" value={quoteattr(value)} style="{style}" vertex="1" parent="1">'
            f'<mxGeometry x="{x}" y="{y}" width="{w}" height="{h}" as="geometry"/></mxCell>'
        )
        return cid

    def _vertex(self, value, style, x, y, w, h):
        assert all(v % 10 == 0 for v in (x, y, w, h)), f"off the 10 px grid: {value!r} {(x, y, w, h)}"
        assert x + w <= self.width and y + h <= self.height, f"off the page: {value!r}"
        cid = self._cell(value, style, x, y, w, h)
        self.geo[cid] = (x, y, w, h)
        return cid

    def icon(self, name, x, y, w=24, h=None):
        """A logo; decoration only, so it is free of the grid and takes no arrows."""
        style = f"shape=image;html=1;aspect=fixed;imageAspect=0;image={image_uri(name)};"
        return self._cell("", style, x, y, w, h or w)

    def label(self, title, detail="", tag="", title_px=None, detail_px=None):
        tp, dp = title_px or self.title_px, detail_px or self.detail_px
        return (
            (f"<font style='font-size:{self.tag_px}px;color:#777777'>{tag}</font><br>" if tag else "")
            + f"<b style='font-size:{tp}px'>{title}</b>"
            + (f"<br><font style='font-size:{dp}px'>{detail}</font>" if detail else "")
        )

    def box(self, kind, title, detail, x, y, w, h, tag="", extra="", icon=None):
        """A box; icon puts a small logo in its top-right corner."""
        fill, stroke, more = KIND[kind]
        cid = self._vertex(self.label(title, detail, tag), BOX.format(fill, stroke, more) + extra, x, y, w, h)
        if icon:
            self.icon(icon, x + w - 30, y + 6)
        return cid

    def card(self, kind, title, detail, x, y, w, h, icon, size=36):
        """A box with its logo centred above the label."""
        fill, stroke, more = KIND[kind]
        cid = self._vertex(self.label(title, detail), BOX.format(fill, stroke, more) + CARD, x, y, w, h)
        self.icon(icon, x + (w - size) / 2, y + 12, size)
        return cid

    def plain(self, kind, html, x, y, w, h, extra=""):
        fill, stroke, more = KIND[kind]
        return self._vertex(html, BOX.format(fill, stroke, more) + f"fontSize={self.detail_px};" + extra, x, y, w, h)

    def event(self, html, x, y, w, h):
        return self._vertex(html, EVENT + f"fontSize={self.title_px};", x, y, w, h)

    def bar(self, html, x, y, w, h):
        return self._vertex(html, BAR + f"fontSize={self.detail_px + 1};", x, y, w, h)

    def group(self, text, x, y, w, h, icon=None):
        cid = self._vertex(text, GROUP + f"fontSize={self.detail_px};" + ("spacingLeft=36;" if icon else ""), x, y, w, h)
        if icon:
            self.icon(icon, x + 10, y + 4, 20)
        return cid

    def region(self, text, x, y, w, h, fill="#f3f8ff", icon=None):
        cid = self._vertex(text, REGION.format(fill) + f"fontSize={self.detail_px + 1};" + ("spacingLeft=36;" if icon else ""), x, y, w, h)
        if icon:
            self.icon(icon, x + 10, y + 4, 20)
        return cid

    def text(self, html, x, y, w, h, extra=""):
        return self._vertex(html, "text;html=1;whiteSpace=wrap;align=left;verticalAlign=middle;" + extra, x, y, w, h)

    def _on_edge(self, cid, pt):
        """The point as fractions of the box, refusing one that isn't on its border."""
        x, y, w, h = self.geo[cid]
        px, py = pt
        inside = x <= px <= x + w and y <= py <= y + h
        border = px in (x, x + w) or py in (y, y + h)
        assert inside and border and px % 10 == 0 and py % 10 == 0, f"{pt} is not on the edge of {cid} {(x, y, w, h)}"
        return (px - x) / w, (py - y) / h

    def link(self, src, dst, a, b, text="", points=(), dashed=False, both=False):
        """An arrow from point a on src's border to point b on dst's border, bending at points."""
        (ex, ey), (nx, ny) = self._on_edge(src, a), self._on_edge(dst, b)
        style = EDGE + f"fontSize={self.detail_px - 1};" + ("dashed=1;" if dashed else "") + (
            "startArrow=block;startFill=1;startSize=7;" if both else "")
        style += (f"exitX={ex:.4f};exitY={ey:.4f};exitDx=0;exitDy=0;exitPerimeter=0;"
                  f"entryX={nx:.4f};entryY={ny:.4f};entryDx=0;entryDy=0;entryPerimeter=0;")
        pts = "".join(f'<mxPoint x="{x}" y="{y}"/>' for x, y in points)
        geometry = (f'<mxGeometry relative="1" as="geometry"><Array as="points">{pts}</Array></mxGeometry>'
                    if pts else '<mxGeometry relative="1" as="geometry"/>')
        self.n += 1
        self.cells.append(
            f'<mxCell id="{self.name.split()[0]}-{self.n}" value={quoteattr(text)} style="{style}" edge="1" parent="1" '
            f'source="{src}" target="{dst}">{geometry}</mxCell>'
        )

    def down(self, src, dst, x, text="", **kw):
        """Straight vertical at x, from whichever box is higher to the other."""
        (_, sy, _, sh), (_, dy, _, dh) = self.geo[src], self.geo[dst]
        if dy > sy:
            self.link(src, dst, (x, sy + sh), (x, dy), text, **kw)
        else:
            self.link(src, dst, (x, sy), (x, dy + dh), text, **kw)

    def across(self, src, dst, y, text="", **kw):
        """Straight horizontal at y."""
        (sx, _, sw, _), (dx, _, dw, _) = self.geo[src], self.geo[dst]
        if dx > sx:
            self.link(src, dst, (sx + sw, y), (dx, y), text, **kw)
        else:
            self.link(src, dst, (sx, y), (dx + dw, y), text, **kw)

    def elbow(self, src, dst, via_y, text="", src_x=None, dst_x=None, **kw):
        """Down from src's bottom to via_y, across, then down into dst's top."""
        (sx, sy, sw, sh), (dx, dy, dw, _) = self.geo[src], self.geo[dst]
        a = src_x if src_x is not None else sx + sw // 2
        b = dst_x if dst_x is not None else dx + dw // 2
        self.link(src, dst, (a, sy + sh), (b, dy), text, points=[(a, via_y), (b, via_y)], **kw)

    def legend(self, x, y, items, step=200):
        for i, (kind, text) in enumerate(items):
            fill, stroke, more = KIND[kind]
            left = x + i * step
            self._vertex("", f"rounded=1;html=1;strokeWidth=2;fillColor={fill};strokeColor={stroke};{more}", left, y, 20, 20)
            self.text(text, left + 30, y, step - 40, 20, f"fontSize={self.detail_px};")

    def xml(self) -> str:
        return (
            f'<diagram id="page-{self.name.split()[0]}" name={quoteattr(self.name)}>'
            f'<mxGraphModel grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" '
            f'pageScale="1" pageWidth="{self.width}" pageHeight="{self.height}" math="0" shadow="0">'
            f'<root><mxCell id="0"/><mxCell id="1" parent="0"/>{"".join(self.cells)}</root></mxGraphModel></diagram>'
        )


ARCH_LEGEND = [("edge", "Front door"), ("service", "Service behind Kong"), ("worker", "Private worker"),
               ("bus", "Pub/Sub"), ("data", "Data"), ("external", "Outside service")]


def system_architecture() -> Page:
    """Services talk only through one topic and the database; nothing reaches a worker directly."""
    p = Page("1 System architecture", 1260, 830)
    officer = p.box("user", "Loan officer", "browser", 40, 70, 100, 70)
    lb = p.box("edge", "Load balancer", "Cloud Armor:<br>WAF rules,<br>rate limits", 170, 60, 160, 110, icon="googlecloud")
    kong = p.box("edge", "Kong", "API gateway", 370, 60, 150, 60, icon="kong")
    fe = p.box("service", "frontend", "React on nginx", 370, 140, 150, 60, icon="react")
    audit = p.box("service", "audit-metrics", "audit trail, cost totals,<br>stuck-work sweeper", 560, 60, 190, 110, icon="fastapi")
    api = p.box("service", "api", "officer actions, uploads,<br>live updates (WebSocket)", 790, 60, 190, 110, icon="fastapi")
    sched = p.box("external", "Cloud Scheduler", "every 5 minutes", 40, 220, 150, 60)
    bus = p.box("bus", "Pub/Sub topic: domain-events",
                "a filtered pull subscription per role · retried, then dead-lettered after 5 tries", 40, 320, 940, 60,
                icon="googlepubsub")
    workers = p.group("Private workers", 40, 420, 940, 180)
    doc = p.box("worker", "doc-worker", "OCR, classify, extract;<br>rules first, Claude<br>only if needed", 60, 450, 280, 120, icon="langchain")
    det = p.box("worker", "detection-worker", "lead agent + 3 specialists,<br>13 forensic checks in code", 370, 450, 280, 120, icon="langchain")
    case = p.box("worker", "case-worker", "cross-document checks;<br>code verifies every verdict", 680, 450, 280, 120, icon="langchain")
    keda = p.box("gcp", "KEDA", "scales on backlog", 1040, 420, 180, 50, icon="keda")
    claude = p.box("external", "Claude API", "Sonnet and Haiku", 1040, 490, 180, 50, icon="claude")
    regs = p.box("external", "Public registries", "data.gov.sg, URA, OneMap", 1040, 560, 180, 50)
    supa = p.box("data", "Supabase", "Postgres · private file storage · Realtime row changes (to api, then the officer's screen)",
                 40, 680, 1180, 70, icon="supabase")

    p.across(officer, lb, 110, "HTTPS")
    p.across(lb, kong, 90)
    p.across(lb, fe, 160)
    p.across(kong, audit, 90, "/audit")
    p.link(kong, api, (440, 60), (880, 60), "API calls", points=[(440, 30), (880, 30)])
    p.link(api, supa, (980, 110), (1010, 680), points=[(1010, 110)], dashed=True, both=True)
    p.down(api, bus, 880, "commands")
    p.down(bus, audit, 650, "every event", both=True)
    p.down(sched, bus, 110, "sweep")
    for w, x, text in [(doc, 200, "uploaded → analyzed"), (det, 510, "approved → detected"), (case, 820, "requested → completed")]:
        p.down(bus, w, x, text, both=True)
        p.down(w, supa, x, "reads, writes" if w == doc else "", dashed=True, both=True)
    p.across(keda, workers, 440, "scales", dashed=True)
    p.across(workers, claude, 510, "calls", dashed=True)
    p.across(workers, regs, 580, "lookups", dashed=True)
    p.legend(40, 790, ARCH_LEGEND, 190)
    return p


def gcp_infrastructure() -> Page:
    """Where each piece runs on Google Cloud."""
    p = Page("2 GCP infrastructure", 1180, 1010, 14, 12)
    officers = p.box("user", "Loan officers", "browser", 40, 100, 120, 60)
    p.region("Google Cloud · project fyp-six-sevens · all of it in Terraform", 190, 40, 960, 840, "#ffffff", icon="googlecloud")
    p.icon("terraform", 1120, 44, 20)
    lb = p.box("edge", "Global load balancer + Cloud Armor",
               "sixsevens.me · api. · grafana. · managed certificate · WAF rules · rate limits", 220, 100, 900, 60)
    p.region("asia-southeast1 (Singapore)", 210, 180, 920, 680)
    p.group("GKE Autopilot (regional)", 230, 220, 880, 320, icon="gke")
    p.box("ops", "Argo CD", "shows drift from git", 250, 270, 150, 60, icon="argo")
    fe = p.box("gcp", "frontend", "nginx", 430, 270, 140, 60, icon="nginx")
    kong = p.box("gcp", "kong", "the only way in", 600, 270, 140, 60, icon="kong")
    keda = p.box("gcp", "KEDA", "scales on backlog", 770, 270, 140, 60, icon="keda")
    graf = p.box("gcp", "grafana", "5 dashboards", 940, 270, 140, 60, icon="grafana")
    api = p.box("gcp", "api", "1–2 pods", 250, 430, 140, 60, icon="fastapi")
    audit = p.box("gcp", "audit-metrics", "+ sweeper", 410, 430, 140, 60)
    wg = p.group("Workers", 570, 400, 520, 120)
    workers = [(p.box("gcp", name, size, x, 430, 160, 60), x + 80) for name, size, x in [
        ("doc-worker", "1 vCPU · 4 GiB", 580), ("detection-worker", "1 vCPU · 4 GiB", 750), ("case-worker", "0.5 vCPU · 2 GiB", 920)]]
    bus = p.box("bus", "Pub/Sub", "domain-events · a filtered pull subscription per role · dead-letter topic", 250, 580, 840, 60,
                icon="googlepubsub")
    row = [
        ("Cloud Scheduler", "sweep every 5 min"), ("Artifact Registry", "images by digest"),
        ("Cloud Deploy", "releases, rolls back"), ("Binary Authorization", "signed images only"),
        ("Secret Manager", "mounted as files"), ("Cloud Monitoring", "metrics, uptime, SLOs"),
        ("BigQuery", "billing export"), ("Cloud NAT", "one static egress IP"),
    ]
    ids = [p.box("data" if t == "BigQuery" else "gcp", t, d, 240 + (i % 4) * 220, 680 + (i // 4) * 90, 200, 70,
                 icon="bigquery" if t == "BigQuery" else None) for i, (t, d) in enumerate(row)]
    sched, nat = ids[0], ids[-1]
    outside = [p.box("external", "Anthropic API", "Claude Sonnet and Haiku", 430, 930, 200, 60, icon="claude"),
               p.box("external", "Gov registries", "data.gov.sg, URA, OneMap", 670, 930, 200, 60),
               p.box("data", "Supabase", "Postgres, Storage, Realtime", 910, 930, 200, 60, icon="supabase")]

    p.across(officers, lb, 130, "HTTPS")
    p.down(lb, fe, 500, "sixsevens.me")
    p.down(lb, kong, 670, "api.")
    p.down(lb, graf, 1010, "grafana.")
    p.link(kong, api, (620, 330), (320, 430), points=[(620, 360), (320, 360)])
    p.link(kong, audit, (700, 330), (480, 430), "/audit", points=[(700, 380), (480, 380)])
    p.down(keda, wg, 840, "scales", dashed=True)
    p.down(api, bus, 320, "publish")
    p.down(bus, audit, 480, "every event", both=True)
    for w, x in workers:
        p.down(bus, w, x, "pull, publish", both=True)
    p.down(sched, bus, 340, "sweep")
    for i, ext in enumerate(outside):
        p.elbow(nat, ext, 900, "one static IP" if i == 0 else "", dashed=True)
    return p


def stuck_work() -> Page:
    """The sweeper: work stuck past its limit goes back to the worker that owns it."""
    p = Page("4 Stuck work recovery", 1580, 680, 16, 13)
    sched = p.box("external", "Cloud Scheduler", "every 5 minutes", 40, 120, 180, 80)
    topic = p.box("bus", "domain-events", "sweep.requested", 280, 120, 180, 80, icon="googlepubsub")
    sweeper = p.box("service", "Sweeper", "in audit-metrics; finds work past<br>its limit (5, 10 or 15 min)", 540, 90, 280, 140)
    db = p.box("data", "Supabase", "documents and runs", 580, 320, 200, 80, icon="supabase")
    topic2 = p.box("bus", "domain-events", "recovery.requested<br><br>addressed to the<br>owning worker<br><br>up to 3 tries",
                   920, 60, 200, 330, icon="googlepubsub")
    owners = [
        ("doc-worker", "reset to queued and rerun; after<br>3 tries failed, the officer retries", 60),
        ("detection-worker", "reset to approved and rerun; after<br>3 tries left approved with an error", 180),
        ("case-worker", "run marked failed; the officer<br>decides whether to rerun", 300),
    ]
    ids = []
    for name, detail, y in owners:
        o = p.box("worker", name, detail, 1180, y, 360, 90)
        p.across(topic2, o, y + 50)
        ids.append(o)
    out = p.box("bus", "Outcome events", "document.recovered · recovery.exhausted", 1180, 450, 360, 70)
    seen = p.box("ops", "Seen in", "audit trail · Pipeline dashboard · email on give-up", 1180, 570, 360, 70, icon="grafana")
    p.across(sched, topic, 160, "publish")
    p.across(topic, sweeper, 160, "pull")
    p.down(sweeper, db, 680, "reads")
    p.across(sweeper, topic2, 160, "one per<br>stuck item")
    p.down(ids[-1], out, 1360, "each reports")
    p.down(out, seen, 1360)
    return p


def observability() -> Page:
    """Metrics, traces, the audit trail and cost, and where each ends up."""
    p = Page("5 Observability", 1380, 540, 15, 12)
    kong = p.box("edge", "Kong", "status codes, latency", 40, 60, 280, 60, icon="kong")
    svc = p.box("service", "Every backend service", "/metrics: requests, events, stage times,<br>Claude tokens and cost per agent", 40, 150, 280, 110, icon="python")
    prom = p.box("gcp", "Managed Prometheus", "scrapes every 30 s", 400, 60, 240, 200, icon="prometheus")
    mon = p.box("gcp", "Cloud Monitoring", "uptime checks from 3 regions<br><br>SLO: API up 99%<br>measured 99.8%<br><br>SLO: 95% of detections in 3 min<br>measured 100%", 720, 60, 260, 200, icon="googlecloud")
    alerts = p.box("ops", "Alerts by email", "site down, SLO burn, dead letters,<br>5xx over 5%, Claude spend per day", 1060, 60, 280, 90)
    graf = p.box("ops", "Grafana", "Overview, Services, Pipeline,<br>Agents, Cost", 1060, 180, 280, 80, icon="grafana")
    trace = p.box("gcp", "Cloud Trace", "one trace per upload,<br>across services", 40, 320, 280, 70, icon="opentelemetry")
    bq = p.box("data", "BigQuery billing export", "cloud cost by namespace", 720, 310, 260, 70, icon="bigquery")
    events = p.box("data", "audit_events", "every action and its Claude cost", 400, 430, 240, 70, icon="supabase")
    audit = p.box("service", "audit-metrics", "sums cost per document and case", 720, 430, 260, 70)
    app = p.box("service", "In the app", "Claude cost per case", 1060, 430, 280, 70, icon="react")
    p.across(kong, prom, 90, "scraped")
    p.across(svc, prom, 200, "scraped")
    p.across(prom, mon, 160, "stores")
    p.across(mon, alerts, 100)
    p.across(mon, graf, 220, "PromQL")
    p.link(bq, graf, (980, 340), (1200, 260), "SQL", points=[(1200, 340)])
    p.down(svc, trace, 180, "spans", dashed=True)
    p.across(events, audit, 460, "read")
    p.across(audit, app, 460)
    return p


def ci_and_deploy() -> Page:
    """Every push runs the checks in parallel; a green push to main goes through each release gate in turn."""
    # Large type: this page is shown full-width on a slide.
    p = Page("6 CI and deploy", 1640, 880, 22, 17, 14)
    trigger = p.event("<b>Push or pull request</b>", 580, 30, 480, 70)
    p.icon("github", 610, 47, 36)
    p.icon("githubactions", 994, 47, 36)
    jobs = [
        ("Backend", "ci-cd.yml", "ruff lint<br>pyright, no suppressions allowed<br>openapi.json matches the code<br>pytest: 3,990 tests, 85% coverage floor",
         ["python", "ruff", "pytest"]),
        ("Frontend", "ci-cd.yml", "eslint<br>api.gen.ts matches openapi.json<br>tsc type check<br>Vitest unit tests, Playwright regression suite",
         ["typescript", "eslint", "vitest", "playwright"]),
        ("Security", "ci-cd.yml", "Checkov: Terraform, Dockerfiles, workflows<br>pip-audit, npm audit, gitleaks<br>Snyk when a lock file changes<br>"
                                  "terraform validate; Kong, PromQL parse", ["snyk", "terraform"]),
        ("Helm chart", "helm.yml · when the chart changes", "roles match Terraform's table<br>lint and render the chart<br>"
                                                        "Checkov on the rendered chart<br>kind cluster: must-pass, must-block calls",
         ["helm", "kubernetes"]),
    ]
    ids = []
    for i, (title, tag, steps, logos) in enumerate(jobs):
        x = 40 + i * 400
        jid = p.box("code", title, steps, x, 150, 380, 250, tag, LEFT + "fontSize=17;")
        for k, logo in enumerate(logos):
            p.icon(logo, x + 14 + k * 44, 354, 32)
        if title == "Security":
            p.icon("checkov", x + 102, 361, 100, 20)
        p.elbow(trigger, jid, 125)
        ids.append(jid)
    gate = p.event("<b>All green, on main</b><font style='font-size:17px'><br>backend, frontend and security</font>", 520, 450, 600, 70)
    for jid in ids[:3]:
        p.elbow(jid, gate, 425)
    steps = [
        ("Build", "one image per service,<br>tagged with the commit", "docker"),
        ("Trivy scan", "a fixable high or<br>critical blocks", "trivy"),
        ("Sign", "cosign, SBOM, SLSA<br>provenance (Cloud KMS)", "googlecloud"),
        ("Cloud Deploy", "renders the chart<br>by image digest", "googlecloud"),
        ("Binary Authorization", "the cluster admits<br>only signed images", "googlecloud"),
        ("Rolled out on GKE", "live-site checks<br>through Kong", "gke"),
        ("Recorded in git", "digests committed;<br>Argo CD shows Synced", "argo"),
    ]
    chain = [p.card("gcp", t, d, 60 + i * 220, 580, 200, 180, logo) for i, (t, d, logo) in enumerate(steps)]
    p.elbow(gate, chain[0], 550)
    for a, b in zip(chain, chain[1:]):
        p.across(a, b, 670)
    back = p.box("fail", "Rolled back", "to the last good release", 1140, 790, 240, 80)
    p.down(chain[5], back, 1260, "check fails", dashed=True)
    return p


def one_chart() -> Page:
    """Portability: the chart that runs production is the one a bank's platform team would install."""
    p = Page("7 One chart, any Kubernetes", 1180, 480, 20, 15)
    chart = p.box("code", "One Helm chart", "deploy/helm/six-sevens<br>roles from roles.json · network policies · pod security",
                  310, 40, 560, 100, icon="helm")
    targets = [
        ("noai", "kind, in CI", "values-kind.yaml<br>Pub/Sub emulator, stub Supabase<br>must-pass and must-block calls", "EVERY CHART CHANGE", "kubernetes"),
        ("gcp", "GKE Autopilot", "values-prod.yaml<br>Cloud Deploy releases<br>KEDA · Cloud Armor · Binary Authorization", "PRODUCTION TODAY", "gke"),
        ("officer", "GLDB's own Kubernetes", "its own values file<br>its ingress and secrets<br>Argo CD releases from git", "ON-PREMISES OR ANY CLOUD", "kubernetes"),
    ]
    for i, (kind, title, detail, tag, logo) in enumerate(targets):
        # The middle target sits under the chart's centre, so the shared trunk drops straight into it.
        t = p.box(kind, title, detail, 40 + i * 380, 220, 340, 130, tag, icon=logo)
        p.elbow(chart, t, 180)
    p.bar("<b>No code changes between them:</b> the same signed images; only the values file differs", 40, 390, 1100, 60)
    return p


pages = [system_architecture(), gcp_infrastructure(), stuck_work(), observability(), ci_and_deploy(), one_chart()]
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text('<mxfile host="app.diagrams.net" type="device">' + "".join(pg.xml() for pg in pages) + "</mxfile>\n", encoding="utf-8")
print(f"wrote {OUT} with {len(pages)} pages")
