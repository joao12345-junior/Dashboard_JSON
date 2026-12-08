// src/features/remote-access/RemoteDashboard.tsx
import React, { useMemo } from "react";
import { Eye, FileText, MonitorSmartphone, ShieldAlert, Users } from "lucide-react";
import type { Page } from "../../App";
import { btnSecondary } from "../../lib/styles/buttonStyles";
import { plural } from "../../lib/plural";
import { useNetworkPolling } from "../network/hooks/useNetworkPolling";
import { formatEventTime } from "../network/formatEventTime";
import { formatSince } from "../network/format";
import {
	decisionsNotice,
	formatBytes,
	machineLabel,
	peerLabel,
	remoteSummary,
	STATUS_LABEL,
	verdictLabel,
	type DecisionsResponse,
	type FilesResponse,
	type RemoteAlarm,
	type RemoteMachine,
	type RemoteSession,
	type SessionsResponse,
} from "./rustdesk";

const muted: React.CSSProperties = { color: "var(--muted-foreground)" };

const cardStyle: React.CSSProperties = {
	borderRadius: 8,
	border: "1px solid var(--border)",
	backgroundColor: "var(--card)",
	padding: 16,
	display: "flex",
	flexDirection: "column",
	gap: 12,
	minWidth: 0,
};

const cardTitle: React.CSSProperties = { margin: 0, fontSize: 14, fontWeight: 700 };

type Tone = "neutral" | "warning" | "danger";

const TONE_TEXT: Record<Tone, string> = {
	neutral: "var(--foreground)",
	warning: "var(--warning-text)",
	danger: "var(--destructive-text)",
};

function StatCard({
	icon: Icon,
	label,
	value,
	hint,
	tone = "neutral",
	onClick,
}: {
	icon: React.ComponentType<{ size?: number; "aria-hidden"?: boolean | "true"; style?: React.CSSProperties }>;
	label: string;
	value: string;
	hint: string;
	tone?: Tone;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			style={{
				...cardStyle,
				gap: 4,
				textAlign: "left",
				cursor: "pointer",
				font: "inherit",
				color: "inherit",
			}}
		>
			<span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, ...muted }}>
				<Icon size={14} aria-hidden="true" />
				{label}
			</span>
			<span style={{ fontSize: 26, fontWeight: 700, fontVariantNumeric: "tabular-nums", color: TONE_TEXT[tone] }}>{value}</span>
			<span style={{ fontSize: 12, ...muted }}>{hint}</span>
		</button>
	);
}

function count(value: number | null): string {
	return value === null ? "—" : value.toLocaleString("pt-BR");
}

function SessionLine({ s, now, showSince }: { s: RemoteSession; now: Date; showSince: boolean }) {
	return (
		<li style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13, padding: "6px 0", borderBottom: "1px solid var(--border)" }}>
			<span style={{ minWidth: 0 }}>
				<span style={{ fontWeight: 600 }}>{machineLabel(s)}</span>
				<span style={muted}> por {peerLabel(s)}</span>
				{s.decision && (
					<div style={{ fontSize: 11, color: "var(--warning-text)" }}>
						{verdictLabel(s.decision.verdict)} pelo hbbs
					</div>
				)}
			</span>
			<span style={{ flexShrink: 0, textAlign: "right", fontSize: 12, ...muted }} title={formatEventTime(s.started_at)}>
				{showSince ? formatSince(s.started_at, now) : STATUS_LABEL[s.status]}
			</span>
		</li>
	);
}

/// <summary>
/// RustDesk > Painel: um número de cada subpágina (clicável) e as sessões que importam agora.
/// As contas ficam em `remoteSummary` (rustdesk.ts, testado); aqui só desenha.
/// </summary>
export function RemoteDashboard({ isMobile, onNavigate }: { isMobile: boolean; onNavigate: (page: Page) => void }) {
	const sessions = useNetworkPolling<SessionsResponse>("/api/rustdesk/sessions?days=7", "Erro ao buscar as sessões");
	const decisions = useNetworkPolling<DecisionsResponse>("/api/rustdesk/decisions?days=7", "Erro ao buscar as decisões");
	const files = useNetworkPolling<FilesResponse>("/api/rustdesk/files?days=7", "Erro ao buscar os arquivos");
	const alarms = useNetworkPolling<{ alarms: RemoteAlarm[] }>("/api/rustdesk/alarms?days=30", "Erro ao buscar os alarmes");
	const machines = useNetworkPolling<{ machines: RemoteMachine[] }>("/api/rustdesk/machines", "Erro ao buscar as máquinas");
	const now = new Date();
	const summary = useMemo(
		() =>
			remoteSummary(
				{
					sessions: sessions.data,
					decisions: decisions.data,
					files: files.data,
					alarms: alarms.data?.alarms ?? null,
					machines: machines.data?.machines ?? null,
				},
				new Date(),
			),
		[sessions.data, decisions.data, files.data, alarms.data, machines.data],
	);
	const notice = decisionsNotice((summary.blocked7d ?? 0) > 0);
	const errors = [sessions, decisions, files, alarms, machines].filter((s) => s.error && !s.data).length;

	return (
		<>
			{errors > 0 && (
				<p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--destructive-text)" }}>
					{plural(errors, "fonte do Painel não respondeu", "fontes do Painel não responderam")}. Os números com "—" estão sem dados.
				</p>
			)}

			<div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(5, minmax(0, 1fr))", gap: 12 }}>
				<StatCard
					icon={Users}
					label="Sessões hoje"
					value={count(summary.sessionsToday)}
					hint={`${count(summary.sessions7d)} em 7 dias · ${summary.openNow.length} aberta(s) agora`}
					onClick={() => onNavigate("remote-sessions")}
				/>
				<StatCard
					icon={Eye}
					label="Seria barrado (7 dias)"
					value={count(summary.wouldBlock7d)}
					hint={notice.title}
					tone={(summary.blocked7d ?? 0) > 0 ? "danger" : (summary.wouldBlock7d ?? 0) > 0 ? "warning" : "neutral"}
					onClick={() => onNavigate("remote-decisions")}
				/>
				<StatCard
					icon={FileText}
					label="Arquivos que saíram (7 dias)"
					value={count(summary.filesOut7d)}
					hint={`${formatBytes(summary.bytesOut7d)} · ${count(summary.filesIn7d)} entrada(s)`}
					tone={(summary.filesOut7d ?? 0) > 0 ? "warning" : "neutral"}
					onClick={() => onNavigate("remote-files")}
				/>
				<StatCard
					icon={ShieldAlert}
					label="Alarmes de senha (30 dias)"
					value={count(summary.alarms30d)}
					hint="senha errada repetida (força bruta)"
					tone={(summary.alarms30d ?? 0) > 0 ? "danger" : "neutral"}
					onClick={() => onNavigate("remote-alarms")}
				/>
				<StatCard
					icon={MonitorSmartphone}
					label="Máquinas online"
					value={summary.machinesTotal === null ? "—" : `${summary.machinesOnline}/${summary.machinesTotal}`}
					hint="receptor antigo ou contato com o Portão"
					onClick={() => onNavigate("remote-machines")}
				/>
			</div>

			<div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1fr) minmax(0, 1fr)", gap: 16, alignItems: "start" }}>
				<section aria-label="Sessões abertas agora" style={cardStyle}>
					<h3 style={cardTitle}>Abertas agora</h3>
					{!sessions.data ? (
						<p style={{ margin: 0, fontSize: 13, ...muted }}>{sessions.error ? "Sem dados." : "Carregando…"}</p>
					) : summary.openNow.length === 0 ? (
						<p style={{ margin: 0, fontSize: 13, ...muted }}>Ninguém conectado agora.</p>
					) : (
						<ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
							{summary.openNow.map((s) => (
								<SessionLine key={`${s.machine_id}-${s.conn_id}-${s.started_at}`} s={s} now={now} showSince />
							))}
						</ul>
					)}
				</section>
				<section aria-label="Últimas sessões" style={cardStyle}>
					<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
						<h3 style={cardTitle}>Últimas sessões</h3>
						<button type="button" onClick={() => onNavigate("remote-sessions")} style={{ ...btnSecondary, fontSize: 12, padding: "4px 10px" }}>
							Ver todas
						</button>
					</div>
					{!sessions.data ? (
						<p style={{ margin: 0, fontSize: 13, ...muted }}>{sessions.error ? "Sem dados." : "Carregando…"}</p>
					) : summary.recent.length === 0 ? (
						<p style={{ margin: 0, fontSize: 13, ...muted }}>Nenhuma sessão nos últimos 7 dias.</p>
					) : (
						<ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
							{summary.recent.map((s) => (
								<SessionLine key={`${s.machine_id}-${s.conn_id}-${s.started_at}`} s={s} now={now} showSince={false} />
							))}
						</ul>
					)}
				</section>
			</div>
		</>
	);
}
