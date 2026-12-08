// src/features/remote-access/RemoteAccessPage.tsx
import React, { useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Eye, FileText, ShieldAlert } from "lucide-react";
import { PageHeader } from "../../components/PageHeader";
import { SegmentedControl } from "../../components/SegmentedControl";
import { ErrorState } from "../../components/Error";
import type { SharedPageProps } from "../../App";
import { btnSecondary } from "../../lib/styles/buttonStyles";
import { plural } from "../../lib/plural";
import { loadApiConfig } from "../../lib/storage/logPaths";
import { RemoteDashboard } from "./RemoteDashboard";
import { authorizedFetch } from "../../hooks/useAuth";
import { useNetworkPolling } from "../network/hooks/useNetworkPolling";
import { formatEventTime } from "../network/formatEventTime";
import { formatSince } from "../network/format";
import {
	alarmLabel,
	authLabel,
	connTypeLabel,
	decisionsNotice,
	directionLabel,
	fileName,
	formatBytes,
	formatDuration,
	groupDecisions,
	isRealBlock,
	isStaleOpen,
	kindLabel,
	machineDisplayName,
	machineLabel,
	machineSignal,
	peerLabel,
	portaoSummary,
	reasonLabel,
	sessionDurationMs,
	SESSION_STATUSES,
	STATUS_HINT,
	STATUS_LABEL,
	verdictHint,
	verdictLabel,
	VERDICT_HINT,
	visibleVerdicts,
	type DecisionGroup,
	type DecisionsResponse,
	type DecisionVerdict,
	type FilesResponse,
	type RemoteAlarm,
	type RemoteFileTransfer,
	type RemoteMachine,
	type RemoteSession,
	type SessionDecision,
	type SessionStatus,
	type SessionsResponse,
} from "./rustdesk";


const PERIODS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "1", label: "24 h" },
	{ value: "7", label: "7 dias" },
	{ value: "30", label: "30 dias" },
	{ value: "90", label: "90 dias" },
];

const muted: React.CSSProperties = { color: "var(--muted-foreground)" };

const cardStyle: React.CSSProperties = {
	backgroundColor: "var(--card)",
	border: "1px solid var(--border)",
	borderRadius: 8,
	overflow: "hidden",
	flexShrink: 0,
};

const headerCell: React.CSSProperties = {
	fontSize: 10,
	fontWeight: 700,
	color: "var(--muted-foreground)",
	textTransform: "uppercase",
	letterSpacing: "0.1em",
};

const STATUS_COLOR: Record<SessionStatus, string> = {
	concluida: "var(--muted-foreground)",
	aberta: "var(--primary)",
	bloqueada: "var(--destructive)",
	tentativa: "var(--chart-4)",
};

const STATUS_TEXT: Record<SessionStatus, string> = {
	concluida: "var(--foreground)",
	aberta: "var(--foreground)",
	bloqueada: "var(--destructive-text)",
	tentativa: "var(--warning-text)",
};

function chipStyle(active: boolean): React.CSSProperties {
	return {
		display: "inline-flex",
		alignItems: "center",
		gap: 6,
		padding: "4px 10px",
		borderRadius: 999,
		border: `1px solid ${active ? "var(--primary)" : "var(--border)"}`,
		backgroundColor: active ? "color-mix(in oklch, var(--primary) 18%, transparent)" : "transparent",
		color: active ? "var(--foreground)" : "var(--muted-foreground)",
		fontSize: 12,
		fontWeight: 600,
		cursor: "pointer",
		fontFamily: "inherit",
	};
}

const SESSIONS_SETUP = "No servidor: aplicar a migração 022, preencher RUSTDESK_SSH_* no api/.env e reiniciar o LogDashSyslog.";
const DECISIONS_SETUP = "No servidor: aplicar a migração 024, preencher PORTAO_API_KEY no api/.env e reiniciar o LogDashSyslog.";

/** Mensagem quando as tabelas/coletor ainda não existem no servidor. */
function SetupHint({ error, onRetry, setup = SESSIONS_SETUP }: { error: string; onRetry: () => void; setup?: string }) {
	return <ErrorState title="Sem dados do RustDesk" message={`${error}. ${setup}`} onRetry={onRetry} />;
}

/** "Seria barrado" é aviso (amarelo), não bloqueio: só "Barrado" usa a cor de erro. */
function verdictColor(verdict: string): string {
	if (verdict === "BARRADO") return "var(--destructive)";
	if (verdict === "BARRARIA") return "var(--chart-4)";
	return "var(--muted-foreground)";
}

function verdictTextColor(verdict: string): string {
	if (verdict === "BARRADO") return "var(--destructive-text)";
	if (verdict === "BARRARIA") return "var(--warning-text)";
	return "var(--foreground)";
}

/** Decisão do hbbs embaixo da sessão: ocupa da 2ª coluna até o fim (no celular, vira mais uma linha). */
function SessionDecisionLine({ d }: { d: SessionDecision }) {
	return (
		<span style={{ gridColumn: "2 / -1", fontSize: 12, ...muted, minWidth: 0 }}>
			Decisão do hbbs:{" "}
			<span title={verdictHint(d.verdict)} style={{ fontWeight: 700, color: verdictTextColor(d.verdict) }}>
				{verdictLabel(d.verdict)}
			</span>
			{d.reason ? ` · ${reasonLabel(d.reason)}` : ""}
			{d.person ? ` · pedido por ${d.person}` : ""}
		</span>
	);
}

const SESSION_COLUMNS = "150px minmax(140px, 1fr) minmax(170px, 1.2fr) 120px 140px 110px 120px";

function SessionRow({ s, now, isMobile }: { s: RemoteSession; now: Date; isMobile: boolean }) {
	const stale = isStaleOpen(s, now);
	const duration = formatDuration(sessionDurationMs(s, now));
	const statusTitle = stale
		? "Aberta há mais de 12 h: provavelmente o aviso de saída não chegou."
		: STATUS_HINT[s.status];
	return (
		<div
			style={{
				display: isMobile ? "flex" : "grid",
				flexDirection: "column",
				gridTemplateColumns: SESSION_COLUMNS,
				gap: isMobile ? 2 : 12,
				alignItems: isMobile ? "flex-start" : "center",
				padding: "10px 16px",
				borderBottom: "1px solid var(--border)",
				borderLeft: `3px solid ${STATUS_COLOR[s.status]}`,
				fontSize: 13,
			}}
		>
			<span style={{ fontVariantNumeric: "tabular-nums" }}>{formatEventTime(s.started_at)}</span>
			<span style={{ minWidth: 0 }}>
				<span style={{ fontWeight: 600 }}>{machineLabel(s)}</span>
				{s.machine_is_test && <span style={{ fontSize: 11, ...muted }}> · teste</span>}
				<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{s.machine_id}</div>
			</span>
			<span style={{ minWidth: 0 }} title={s.peer_id ? `ID RustDesk ${s.peer_id}` : undefined}>
				{isMobile && <span style={muted}>por </span>}
				<span style={{ fontWeight: 600 }}>{peerLabel(s)}</span>
				{s.peer_name && s.peer_hostname && <span style={muted}> ({s.peer_name})</span>}
				<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{s.peer_ip ?? "IP não informado"}</div>
			</span>
			<span>{s.alarm_type !== null && !s.authenticated_at ? "—" : connTypeLabel(s.conn_type)}</span>
			<span style={muted}>{s.alarm_type !== null && !s.authenticated_at ? "senha errada" : authLabel(s.primary_auth)}</span>
			<span style={{ fontVariantNumeric: "tabular-nums" }}>{duration}</span>
			<span title={statusTitle} style={{ fontWeight: 700, color: STATUS_TEXT[s.status] }}>
				{stale ? "Sem encerramento" : STATUS_LABEL[s.status]}
			</span>
			{s.decision ? <SessionDecisionLine d={s.decision} /> : null}
		</div>
	);
}

function SessionsTab({ isMobile, includeTest }: { isMobile: boolean; includeTest: boolean }) {
	const [days, setDays] = useState("7");
	const [status, setStatus] = useState<SessionStatus | "">("");
	const params = new URLSearchParams({ days });
	if (status) params.set("status", status);
	if (includeTest) params.set("include_test", "1");
	const { data, error, loading, reload } = useNetworkPolling<SessionsResponse>(
		`/api/rustdesk/sessions?${params.toString()}`,
		"Erro ao buscar as sessões",
	);
	const now = new Date();
	const total = data ? SESSION_STATUSES.reduce((sum, s) => sum + data.counts[s], 0) : 0;

	return (
		<>
			<div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
				<SegmentedControl label="Período" options={PERIODS} value={days} onChange={setDays} />
				<div role="group" aria-label="Status" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
					<button type="button" className="ld-chip" aria-pressed={status === ""} onClick={() => setStatus("")} style={chipStyle(status === "")}>
						Todas{data ? ` (${total})` : ""}
					</button>
					{SESSION_STATUSES.map((s) => (
						<button
							key={s}
							type="button"
							className="ld-chip"
							aria-pressed={status === s}
							title={STATUS_HINT[s]}
							onClick={() => setStatus(s)}
							style={chipStyle(status === s)}
						>
							{STATUS_LABEL[s]}
							{data ? ` (${data.counts[s]})` : ""}
						</button>
					))}
				</div>
			</div>

			{error && !data ? (
				<SetupHint error={error} onRetry={reload} />
			) : !data ? (
				<p style={muted}>{loading ? "Carregando…" : ""}</p>
			) : data.sessions.length === 0 ? (
				<div style={{ ...cardStyle, padding: 24, textAlign: "center", ...muted }}>
					Nenhuma sessão {status ? `"${STATUS_LABEL[status]}" ` : ""}no período.
				</div>
			) : (
				<div style={cardStyle}>
					{!isMobile && (
						<div style={{ display: "grid", gridTemplateColumns: SESSION_COLUMNS, gap: 12, padding: "10px 16px", borderBottom: "1px solid var(--border)", borderLeft: "3px solid transparent" }}>
							{["Início", "Máquina acessada", "Quem acessou", "Tipo", "Autenticação", "Duração", "Status"].map((h) => (
								<span key={h} style={headerCell}>
									{h}
								</span>
							))}
						</div>
					)}
					{data.sessions.map((s) => (
						<SessionRow key={`${s.machine_id}-${s.conn_id}-${s.started_at}`} s={s} now={now} isMobile={isMobile} />
					))}
					{data.truncated && (
						<div style={{ padding: "8px 16px", fontSize: 12, ...muted }}>Mostrando as 1.000 mais recentes. Diminua o período.</div>
					)}
				</div>
			)}
		</>
	);
}

function AlarmsTab({ includeTest }: { includeTest: boolean }) {
	const { data, error, reload } = useNetworkPolling<{ alarms: RemoteAlarm[] }>(
		`/api/rustdesk/alarms?days=90${includeTest ? "&include_test=1" : ""}`,
		"Erro ao buscar os alarmes",
	);
	if (error && !data) return <SetupHint error={error} onRetry={reload} />;
	if (!data) return <p style={muted}>Carregando…</p>;
	if (data.alarms.length === 0)
		return (
			<div style={{ ...cardStyle, padding: 24, textAlign: "center", ...muted }}>
				Nenhum alarme de senha nos últimos 90 dias. Senha errada isolada não gera alarme: só repetição (força bruta).
			</div>
		);
	return (
		<div style={cardStyle}>
			<ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
				{data.alarms.map((a, i) => (
					<li key={`${a.received_at}-${i}`} style={{ display: "flex", gap: 12, padding: "10px 16px", borderBottom: "1px solid var(--border)", borderLeft: "3px solid var(--destructive)", fontSize: 13 }}>
						<ShieldAlert size={16} aria-hidden="true" style={{ flexShrink: 0, color: "var(--destructive-text)", marginTop: 2 }} />
						<div style={{ minWidth: 0 }}>
							<div style={{ fontWeight: 600 }}>{alarmLabel(a.alarm_type)}</div>
							<div style={{ fontSize: 12, ...muted }}>
								{formatEventTime(a.received_at)} · em {machineLabel(a)} · por {a.peer_name ?? a.peer_id ?? "desconhecido"}
								{a.peer_ip ? ` de ${a.peer_ip}` : ""}
							</div>
						</div>
					</li>
				))}
			</ul>
		</div>
	);
}

/** O motivo vem logo depois do horário: parte dos motivos depende da época (ex.: máquina catalogada depois). */
const DECISION_COLUMNS = "150px minmax(200px, 1.4fr) minmax(140px, 1fr) minmax(150px, 1fr) 150px";

function DecisionRow({ g, isMobile }: { g: DecisionGroup; isMobile: boolean }) {
	const kinds = g.kinds.map(kindLabel).join(" + ") || "—";
	return (
		<div
			style={{
				display: isMobile ? "flex" : "grid",
				flexDirection: "column",
				gridTemplateColumns: DECISION_COLUMNS,
				gap: isMobile ? 2 : 12,
				alignItems: isMobile ? "flex-start" : "center",
				padding: "10px 16px",
				borderBottom: "1px solid var(--border)",
				borderLeft: `3px solid ${verdictColor(g.verdict)}`,
				fontSize: 13,
			}}
		>
			<span style={{ fontVariantNumeric: "tabular-nums" }}>{formatEventTime(g.decided_at)}</span>
			<span style={{ minWidth: 0 }}>
				<span title={verdictHint(g.verdict)} style={{ fontWeight: 700, color: verdictTextColor(g.verdict) }}>
					{verdictLabel(g.verdict)}
				</span>
				{g.reasons.length > 0 ? (
					g.reasons.map((r) => (
						<div key={r} style={{ fontSize: 12, ...muted }}>
							{reasonLabel(r)}
						</div>
					))
				) : (
					<div style={{ fontSize: 12, ...muted }}>sem motivo informado</div>
				)}
			</span>
			<span style={{ minWidth: 0 }}>
				{isMobile && <span style={muted}>em </span>}
				<span style={{ fontWeight: 600 }}>{machineLabel(g)}</span>
				{g.machine_is_test && <span style={{ fontSize: 11, ...muted }}> · teste</span>}
				<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{g.machine_id ?? "—"}</div>
			</span>
			<span style={{ minWidth: 0 }} title="IP público de quem pediu a conexão (não o da máquina de destino)">
				{isMobile && <span style={muted}>de </span>}
				{g.person ? (
					<>
						<span style={{ fontWeight: 600 }}>{g.person}</span>
						<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{g.origin_ip ?? "IP não informado"}</div>
					</>
				) : (
					<>
						<span style={{ fontFamily: "monospace" }}>{g.origin_ip ?? "IP não informado"}</span>
						<div style={{ fontSize: 11, ...muted }}>pessoa não identificada</div>
					</>
				)}
			</span>
			<span>
				<span title={g.rows.length > 1 ? `${g.rows.length} registros nesta tentativa` : undefined}>
					{kinds}
					{g.rows.length > 1 && <span style={{ fontSize: 11, ...muted }}> · ×{g.rows.length}</span>}
				</span>
				{g.session ? (
					<div style={{ fontSize: 11, ...muted }} title={`Conexão aberta em ${formatEventTime(g.session.started_at)}`}>
						Sessão: {STATUS_LABEL[g.session.status]}
					</div>
				) : isRealBlock(g) ? (
					// Fase 2: Barrado sem conn_open depois é o bloqueio de verdade. Na fase 1 a falta de
					// sessão não prova nada (rede local, relé, máquina sem auditoria), então não aparece.
					<div style={{ fontSize: 11, fontWeight: 700, color: "var(--destructive-text)" }}>Sem sessão</div>
				) : null}
			</span>
		</div>
	);
}

function DecisionsTab({ isMobile, includeTest }: { isMobile: boolean; includeTest: boolean }) {
	const [days, setDays] = useState("7");
	const [verdict, setVerdict] = useState<DecisionVerdict | "">("");
	const params = new URLSearchParams({ days });
	if (verdict) params.set("verdict", verdict);
	if (includeTest) params.set("include_test", "1");
	const { data, error, loading, reload } = useNetworkPolling<DecisionsResponse>(
		`/api/rustdesk/decisions?${params.toString()}`,
		"Erro ao buscar as decisões",
	);
	const groups = useMemo(() => (data ? groupDecisions(data.decisions) : []), [data]);
	const total = data ? Object.values(data.counts).reduce((sum, n) => sum + n, 0) : 0;
	// A contagem não usa o filtro de veredito: vale para o período inteiro.
	const notice = decisionsNotice((data?.counts.BARRADO ?? 0) > 0);
	const chips = visibleVerdicts(data?.counts, verdict);

	return (
		<>
			<div
				role="note"
				style={{
					display: "flex",
					gap: 10,
					alignItems: "flex-start",
					padding: "10px 14px",
					borderRadius: 8,
					border: "1px solid var(--chart-4)",
					backgroundColor: "color-mix(in oklch, var(--chart-4) 12%, transparent)",
					fontSize: 12,
					flexShrink: 0,
				}}
			>
				<Eye size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1, color: "var(--warning-text)" }} />
				<div>
					<div style={{ fontWeight: 700, color: "var(--warning-text)" }}>{notice.title}</div>
					<div style={{ color: "var(--foreground)" }}>{notice.body}</div>
				</div>
			</div>

			<div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
				<SegmentedControl label="Período" options={PERIODS} value={days} onChange={setDays} />
				<div role="group" aria-label="Veredito" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
					<button type="button" className="ld-chip" aria-pressed={verdict === ""} onClick={() => setVerdict("")} style={chipStyle(verdict === "")}>
						Todas{data ? ` (${total})` : ""}
					</button>
					{chips.map((v) => (
						<button
							key={v}
							type="button"
							className="ld-chip"
							aria-pressed={verdict === v}
							title={VERDICT_HINT[v]}
							onClick={() => setVerdict(v)}
							style={chipStyle(verdict === v)}
						>
							{verdictLabel(v)}
							{data ? ` (${data.counts[v] ?? 0})` : ""}
						</button>
					))}
				</div>
			</div>

			{error && !data ? (
				<SetupHint error={error} onRetry={reload} setup={DECISIONS_SETUP} />
			) : !data ? (
				<p style={muted}>{loading ? "Carregando…" : ""}</p>
			) : groups.length === 0 ? (
				<div style={{ ...cardStyle, padding: 24, textAlign: "center", ...muted }}>
					Nenhuma decisão {verdict ? `"${verdictLabel(verdict)}" ` : ""}no período.
				</div>
			) : (
				<div style={cardStyle}>
					{!isMobile && (
						<div style={{ display: "grid", gridTemplateColumns: DECISION_COLUMNS, gap: 12, padding: "10px 16px", borderBottom: "1px solid var(--border)", borderLeft: "3px solid transparent" }}>
							{["Quando", "Decisão e motivo", "Máquina de destino", "Quem pediu", "Conexão"].map((h) => (
								<span key={h} style={headerCell}>
									{h}
								</span>
							))}
						</div>
					)}
					{groups.map((g) => (
						<DecisionRow key={g.key} g={g} isMobile={isMobile} />
					))}
					{data.truncated && (
						<div style={{ padding: "8px 16px", fontSize: 12, ...muted }}>Mostrando as 1.000 mais recentes. Diminua o período.</div>
					)}
				</div>
			)}
		</>
	);
}

const FILE_COLUMNS = "150px minmax(140px, 1fr) minmax(190px, 1.2fr) minmax(150px, 1fr) 150px";

function FileRow({ f, isMobile }: { f: RemoteFileTransfer; isMobile: boolean }) {
	const [open, setOpen] = useState(false);
	const Icon = f.direction === "in" ? ArrowDownToLine : f.direction === "out" ? ArrowUpFromLine : FileText;
	return (
		<div style={{ borderBottom: "1px solid var(--border)", borderLeft: `3px solid ${f.direction === "out" ? "var(--chart-4)" : "var(--border)"}` }}>
			<div
				style={{
					display: isMobile ? "flex" : "grid",
					flexDirection: "column",
					gridTemplateColumns: FILE_COLUMNS,
					gap: isMobile ? 2 : 12,
					alignItems: isMobile ? "flex-start" : "center",
					padding: "10px 16px",
					fontSize: 13,
				}}
			>
				<span style={{ fontVariantNumeric: "tabular-nums" }}>{formatEventTime(f.received_at)}</span>
				<span style={{ minWidth: 0 }}>
					{isMobile && <span style={muted}>em </span>}
					<span style={{ fontWeight: 600 }}>{machineLabel(f)}</span>
					{f.machine_is_test && <span style={{ fontSize: 11, ...muted }}> · teste</span>}
					<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{f.machine_id ?? "—"}</div>
				</span>
				<span style={{ display: "inline-flex", gap: 8, alignItems: "center", minWidth: 0 }}>
					<Icon size={16} aria-hidden="true" style={{ flexShrink: 0, color: f.direction === "out" ? "var(--warning-text)" : "var(--muted-foreground)" }} />
					<span>
						<span style={{ fontWeight: 600 }}>{directionLabel(f.direction)}</span>
						<div style={{ fontSize: 12, ...muted }}>
							{plural(f.count, "arquivo", "arquivos")} · {formatBytes(f.total_bytes)}
						</div>
					</span>
				</span>
				<span style={{ minWidth: 0 }} title={f.peer_id ? `ID RustDesk ${f.peer_id}` : undefined}>
					{isMobile && <span style={muted}>por </span>}
					<span style={{ fontWeight: 600 }}>{f.peer_name ?? f.peer_id ?? "desconhecido"}</span>
					<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{f.peer_ip ?? "IP não informado"}</div>
				</span>
				<span>
					{f.items.length > 0 && (
						<button
							type="button"
							aria-expanded={open}
							onClick={() => setOpen((v) => !v)}
							style={{ ...btnSecondary, fontSize: 12, padding: "4px 10px" }}
						>
							{open ? "Ocultar arquivos" : "Ver arquivos"}
						</button>
					)}
				</span>
			</div>
			{open && (
				<ul style={{ listStyle: "none", margin: 0, padding: "0 16px 10px", display: "flex", flexDirection: "column", gap: 4 }}>
					{f.items.map((item, i) => (
						<li key={`${item.path}-${i}`} style={{ display: "flex", gap: 12, fontSize: 12, minWidth: 0 }}>
							<span style={{ fontVariantNumeric: "tabular-nums", ...muted, flexShrink: 0, width: 70, textAlign: "right" }}>{formatBytes(item.bytes)}</span>
							<span style={{ minWidth: 0, overflowWrap: "anywhere" }} title={item.path}>
								<span style={{ fontWeight: 600 }}>{fileName(item.path) || "(sem nome)"}</span>
								<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{item.path}</div>
							</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function FilesTab({ isMobile, includeTest }: { isMobile: boolean; includeTest: boolean }) {
	const [days, setDays] = useState("7");
	const params = new URLSearchParams({ days });
	if (includeTest) params.set("include_test", "1");
	const { data, error, loading, reload } = useNetworkPolling<FilesResponse>(
		`/api/rustdesk/files?${params.toString()}`,
		"Erro ao buscar as transferências de arquivo",
	);
	return (
		<>
			<div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
				<SegmentedControl label="Período" options={PERIODS} value={days} onChange={setDays} />
				<span style={{ fontSize: 12, ...muted }}>Os caminhos podem ter nomes de clientes e projetos: ficam recolhidos.</span>
			</div>
			{error && !data ? (
				<SetupHint error={error} onRetry={reload} />
			) : !data ? (
				<p style={muted}>{loading ? "Carregando…" : ""}</p>
			) : data.files.length === 0 ? (
				<div style={{ ...cardStyle, padding: 24, textAlign: "center", ...muted }}>Nenhuma transferência de arquivo no período.</div>
			) : (
				<div style={cardStyle}>
					{!isMobile && (
						<div style={{ display: "grid", gridTemplateColumns: FILE_COLUMNS, gap: 12, padding: "10px 16px", borderBottom: "1px solid var(--border)", borderLeft: "3px solid transparent" }}>
							{["Quando", "Máquina acessada", "Sentido", "Quem transferiu", ""].map((h) => (
								<span key={h || "acao"} style={headerCell}>
									{h}
								</span>
							))}
						</div>
					)}
					{data.files.map((f, i) => (
						<FileRow key={`${f.received_at}-${f.conn_id ?? "x"}-${i}`} f={f} isMobile={isMobile} />
					))}
					{data.truncated && <div style={{ padding: "8px 16px", fontSize: 12, ...muted }}>Mostrando as 500 mais recentes. Diminua o período.</div>}
				</div>
			)}
		</>
	);
}

/** Máquina sem nenhum sysinfo: o LogDash não sabe usuário, sistema nem sinal (não é "ninguém logado"). */
const NO_STATE_HINT =
	"Nem o receptor antigo nem o Portão informaram o estado desta máquina (o relato ao Portão não é sinal de online).";

/** O heartbeat do Portão não tem autenticação: "online" é informação de auditoria, não identidade. */
const PORTAO_SIGNAL_HINT = "contato com o Portão (heartbeat sem autenticação: informação de auditoria, não prova de identidade)";

function MachinesTab({ isMobile }: { isMobile: boolean }) {
	const { data, error, reload } = useNetworkPolling<{ machines: RemoteMachine[] }>(
		"/api/rustdesk/machines",
		"Erro ao buscar as máquinas",
	);
	const [saving, setSaving] = useState<string | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const now = new Date();

	async function toggleTest(m: RemoteMachine) {
		setSaving(m.machine_id);
		setSaveError(null);
		try {
			const { api } = loadApiConfig();
			const res = await authorizedFetch(`${api}/api/rustdesk/machines/${encodeURIComponent(m.machine_id)}/test`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ is_test: !m.is_test }),
			});
			if (!res.ok) throw new Error("não foi possível salvar");
			reload();
		} catch (e) {
			setSaveError(e instanceof Error ? e.message : "erro");
		} finally {
			setSaving(null);
		}
	}

	if (error && !data) return <SetupHint error={error} onRetry={reload} />;
	if (!data) return <p style={muted}>Carregando…</p>;
	const columns = "minmax(160px, 1.2fr) minmax(150px, 1fr) minmax(180px, 1.3fr) 130px 110px 150px";
	return (
		<>
			{saveError && <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--destructive-text)" }}>Erro: {saveError}</p>}
			<div style={cardStyle}>
				{!isMobile && (
					<div style={{ display: "grid", gridTemplateColumns: columns, gap: 12, padding: "10px 16px", borderBottom: "1px solid var(--border)" }}>
						{["Máquina", "Usuário", "Sistema", "Último sinal", "Sessões 30 d", ""].map((h) => (
							<span key={h} style={headerCell}>
								{h}
							</span>
						))}
					</div>
				)}
				{data.machines.map((m) => {
					const signal = machineSignal(m, now);
					const online = signal?.online ?? false;
					const os = m.os ?? m.portao_os ?? null;
					const version = m.version ?? m.portao_version ?? null;
					return (
						<div
							key={m.machine_id}
							style={{
								display: isMobile ? "flex" : "grid",
								flexDirection: "column",
								gridTemplateColumns: columns,
								gap: isMobile ? 2 : 12,
								alignItems: isMobile ? "flex-start" : "center",
								padding: "10px 16px",
								borderBottom: "1px solid var(--border)",
								fontSize: 13,
								opacity: m.is_test ? 0.65 : 1,
							}}
						>
							<span style={{ display: "inline-flex", gap: 8, alignItems: "center", minWidth: 0 }}>
								<span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: 999, flexShrink: 0, backgroundColor: online ? "var(--primary)" : "var(--muted-foreground)" }} />
								<span style={{ minWidth: 0 }}>
									<span style={{ fontWeight: 600 }}>{machineDisplayName(m)}</span>
									{m.is_test && <span style={{ fontSize: 11, ...muted }}> · teste</span>}
									<div style={{ fontSize: 11, ...muted, fontFamily: "monospace" }}>{m.machine_id}</div>
									{portaoSummary(m) && <div style={{ fontSize: 11, ...muted }} title="Catálogo do Portão">{portaoSummary(m)}</div>}
								</span>
							</span>
							<span>
								{!m.last_sysinfo_at ? (
									m.portao_windows_user ? (
										<span
											style={muted}
											title={`Último relato ao Portão${m.portao_reported_at ? ` em ${formatEventTime(m.portao_reported_at)}` : ""}: pode estar desatualizado.`}
										>
											{m.portao_windows_user} (relatado ao Portão)
										</span>
									) : (
										<span style={muted} title={NO_STATE_HINT}>
											—
										</span>
									)
								) : (
									(m.username ?? <span style={muted}>ninguém logado{m.last_username ? ` (último: ${m.last_username})` : ""}</span>)
								)}
							</span>
							<span
								style={{ fontSize: 12, ...muted }}
								title={[m.memory ?? m.portao_memory, m.portao_cpu].filter(Boolean).join(" · ") || undefined}
							>
								{os ?? "—"}
								{version ? ` · RustDesk ${version}` : ""}
							</span>
							<span
								title={signal ? `${formatEventTime(signal.at)} · ${signal.source === "portao" ? PORTAO_SIGNAL_HINT : "sysinfo do receptor antigo"}` : NO_STATE_HINT}
								style={{ color: online ? "var(--foreground)" : "var(--muted-foreground)" }}
							>
								{signal ? (online ? "online" : formatSince(signal.at, now)) : "desconhecido"}
							</span>
							<span style={{ fontVariantNumeric: "tabular-nums" }}>
								{m.sessions_30d}
								{m.blocked_30d > 0 && <span style={{ color: "var(--destructive-text)", fontWeight: 700 }}> · {m.blocked_30d} bloq.</span>}
							</span>
							<button
								type="button"
								onClick={() => void toggleTest(m)}
								disabled={saving === m.machine_id}
								title="Máquina de teste (VM de laboratório, notebook do técnico) some das listas de sessões e alarmes"
								style={{ ...btnSecondary, fontSize: 12, padding: "4px 10px", justifySelf: "start" }}
							>
								{m.is_test ? "Desmarcar teste" : "Marcar como teste"}
							</button>
						</div>
					);
				})}
			</div>
		</>
	);
}

export type RemoteView = "dashboard" | "sessions" | "decisions" | "files" | "alarms" | "machines";

/** Título e subtítulo de cada subpágina (como "Rede — Painel"). */
const VIEW_META: Record<RemoteView, { title: string; subtitle: string; testToggle: boolean }> = {
	dashboard: { title: "RustDesk — Painel", subtitle: "Resumo do acesso remoto · clique num número para ver a lista", testToggle: false },
	sessions: { title: "RustDesk — Sessões", subtitle: "Quem acessou qual máquina, de onde, quando e como entrou", testToggle: true },
	decisions: { title: "RustDesk — Decisões", subtitle: "O que o hbbs permitiria ou barraria (via Portão Optare)", testToggle: true },
	files: { title: "RustDesk — Arquivos", subtitle: "Arquivos que saíram ou entraram nas máquinas acessadas", testToggle: true },
	alarms: { title: "RustDesk — Alarmes", subtitle: "Senha errada repetida (força bruta)", testToggle: true },
	machines: { title: "RustDesk — Máquinas", subtitle: "Receptor antigo e catálogo do Portão · marcação de teste", testToggle: false },
};

/// <summary>
/// Seção RustDesk (auditoria do acesso remoto da Optare), organizada como a Rede: uma página por
/// item da barra lateral. Fontes: o receptor antigo (SFTP do VPS, a cada 5 min) e o Portão Optare
/// (a cada 1 min). Subpáginas:
///  - Painel: um número de cada subpágina e as sessões que importam agora (RemoteDashboard.tsx);
///  - Sessões: quem acessou qual máquina, de onde, quando, quanto tempo e como entrou, com a
///    decisão do hbbs embaixo (casamento feito na API);
///  - Decisões: o que o hbbs permitiria ou barraria; fase 1 = só observação;
///  - Arquivos: transferências (saiu/entrou, quantos, tamanho, quem), caminhos recolhidos;
///  - Alarmes: senha errada repetida (força bruta), o único sinal que o RustDesk avisa;
///  - Máquinas: sysinfo do receptor antigo + catálogo do Portão, e a marcação de "teste".
/// As regras de exibição ficam em `rustdesk.ts`.
/// </summary>
export function RemoteAccessPage({ isMobile, onNavigate, view }: SharedPageProps & { view: RemoteView }) {
	const [includeTest, setIncludeTest] = useState(false);
	const [reloadKey, setReloadKey] = useState(0);
	const meta = VIEW_META[view];

	return (
		<div style={{ display: "flex", flex: 1, minWidth: 0, height: "100vh", overflow: "hidden", backgroundColor: "var(--background)" }}>
			<main
				style={{
					flex: 1,
					padding: isMobile ? "64px 16px 16px" : "32px",
					display: "flex",
					flexDirection: "column",
					gap: 16,
					minHeight: 0,
					overflowY: "auto",
					overflowX: "hidden",
				}}
			>
				<PageHeader title={meta.title} subtitle={meta.subtitle} spacing="compact" wrap>
					<button onClick={() => setReloadKey((k) => k + 1)} style={btnSecondary}>
						↺ Recarregar
					</button>
				</PageHeader>

				{meta.testToggle && (
					<label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, ...muted, cursor: "pointer", alignSelf: "flex-start" }}>
						<input type="checkbox" checked={includeTest} onChange={(e) => setIncludeTest(e.target.checked)} />
						Mostrar máquinas de teste
					</label>
				)}

				<div key={`${view}-${reloadKey}`} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
					{view === "dashboard" && <RemoteDashboard isMobile={isMobile} onNavigate={onNavigate} />}
					{view === "sessions" && <SessionsTab isMobile={isMobile} includeTest={includeTest} />}
					{view === "decisions" && <DecisionsTab isMobile={isMobile} includeTest={includeTest} />}
					{view === "files" && <FilesTab isMobile={isMobile} includeTest={includeTest} />}
					{view === "alarms" && <AlarmsTab includeTest={includeTest} />}
					{view === "machines" && <MachinesTab isMobile={isMobile} />}
				</div>

				<p style={{ margin: 0, fontSize: 11, ...muted }}>
					Os registros contêm IPs e nomes de pessoas e ficam 365 dias no LogDash.
					{view === "sessions" &&
						' Senha errada isolada não gera aviso no RustDesk: "Tentativa" é conexão pedida que não entrou; "Bloqueada" é repetição de senha errada.'}
				</p>
			</main>
		</div>
	);
}
