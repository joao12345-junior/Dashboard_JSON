// src/features/remote-access/rustdesk.ts
//
// Tipos e regras puras da tela "Acesso remoto" (auditoria do RustDesk). Os dados vêm de
// GET /api/rustdesk/sessions | /alarms | /decisions | /machines (coletor a cada 5 min,
// migrações 022 e 024).
// Sem React e sem fetch: testado com vitest.

export type SessionStatus = "concluida" | "aberta" | "bloqueada" | "tentativa";

export interface RemoteSession {
	/** Máquina ACESSADA (ID do RustDesk). */
	machine_id: string;
	machine_name: string | null;
	machine_is_test: boolean;
	conn_id: number;
	started_at: string;
	authenticated_at: string | null;
	ended_at: string | null;
	/** Quem acessou: ID e nome do RustDesk dele. */
	peer_id: string | null;
	peer_name: string | null;
	peer_ip: string | null;
	/** Nome do computador de quem acessou, se ele também está cadastrado. */
	peer_hostname: string | null;
	primary_auth: number | null;
	conn_type: number | null;
	/** Texto: o número passa do que o JavaScript guarda sem perder dígitos. */
	session_id: string | null;
	alarm_type: number | null;
	status: SessionStatus;
	/** Decisão do hbbs (Portão) que casou com esta conexão; null ou ausente = nenhuma casou. */
	decision?: SessionDecision | null;
}

/// <summary>
/// Decisão do hbbs casada com a sessão. Regra (medida pelo Portão em 08/12/2026): mesma máquina,
/// mesmo IP de origem e o conn_open de 0 a 5 s depois da decisão. Casamento feito na API.
/// </summary>
export interface SessionDecision {
	id: number;
	decided_at: string;
	verdict: string;
	reason: string | null;
	person: string | null;
	kind: string | null;
}

export interface SessionsResponse {
	days: number;
	sessions: RemoteSession[];
	counts: Record<SessionStatus, number>;
	truncated: boolean;
}

export interface RemoteAlarm {
	received_at: string;
	machine_id: string | null;
	machine_name: string | null;
	conn_id: number | null;
	alarm_type: number | null;
	peer_id: string | null;
	peer_name: string | null;
	peer_ip: string | null;
}

export interface RemoteMachine {
	machine_id: string;
	hostname: string | null;
	/** Logado no último sinal; null = ninguém. */
	username: string | null;
	last_username: string | null;
	os: string | null;
	version: string | null;
	memory: string | null;
	source_ip: string | null;
	is_test: boolean;
	first_seen_at: string | null;
	last_sysinfo_at: string | null;
	sessions_30d: number;
	blocked_30d: number;
	last_session_at: string | null;
	/** Retrato do Portão (migração 025). Ausente/null = o Portão não conhece a máquina. */
	portao_kind?: string | null;
	portao_name?: string | null;
	portao_computer?: string | null;
	/** Usuário que o Portão recebeu no último relato: pode estar desatualizado. */
	portao_windows_user?: string | null;
	portao_person?: string | null;
	/** Só informação: "Coringa" NÃO quer dizer máquina de reserva. */
	portao_disciplines?: string[];
	/** Último relato (sysinfo) ao Portão. NÃO é heartbeat: nunca usar para "online". */
	portao_reported_at?: string | null;
	/** ultimoContatoEm: heartbeat ou relato, o mais recente (migração 026). Heartbeat sem autenticação. */
	portao_last_contact_at?: string | null;
	portao_os?: string | null;
	portao_version?: string | null;
	portao_memory?: string | null;
	portao_cpu?: string | null;
}

const MACHINE_KIND_LABEL: Record<string, string> = {
	catalogada: "Catalogada",
	dispositivo: "Dispositivo de funcionário",
	vista: "Vista (sem catálogo nem dono)",
};

export function machineKindLabel(kind: string | null | undefined): string | null {
	if (!kind) return null;
	return MACHINE_KIND_LABEL[kind] ?? kind;
}

/** Nome da máquina: o do receptor antigo, senão o do catálogo do Portão, senão o computador, senão o ID. */
export function machineDisplayName(
	m: Pick<RemoteMachine, "machine_id" | "hostname" | "portao_name" | "portao_computer">,
): string {
	return m.hostname ?? m.portao_name ?? m.portao_computer ?? m.machine_id;
}

/** Linha do Portão embaixo do nome: tipo · dono · disciplinas. null = o Portão não conhece. */
export function portaoSummary(
	m: Pick<RemoteMachine, "portao_kind" | "portao_person" | "portao_disciplines">,
): string | null {
	const parts = [machineKindLabel(m.portao_kind)];
	if (m.portao_person) parts.push(`dono: ${m.portao_person}`);
	if (m.portao_disciplines && m.portao_disciplines.length > 0) parts.push(m.portao_disciplines.join(", "));
	const text = parts.filter((p): p is string => Boolean(p)).join(" · ");
	return text || null;
}

// ---------------------------------------------------------------------------------------------
// Transferências de arquivo (/api/audit/file). Os caminhos trazem nomes de clientes e projetos.
// ---------------------------------------------------------------------------------------------

export type FileDirection = "out" | "in";

export interface RemoteFileTransfer {
	received_at: string;
	/** Máquina ACESSADA. */
	machine_id: string | null;
	machine_name: string | null;
	machine_is_test: boolean;
	conn_id: number | null;
	/** "out" = saiu da máquina acessada; "in" = entrou nela; null = tipo desconhecido. */
	direction: FileDirection | null;
	count: number;
	total_bytes: number | null;
	peer_id: string | null;
	peer_name: string | null;
	peer_ip: string | null;
	items: { path: string; bytes: number | null }[];
}

export interface FilesResponse {
	days: number;
	files: RemoteFileTransfer[];
	truncated: boolean;
}

export function directionLabel(direction: FileDirection | null): string {
	if (direction === "out") return "Saiu da máquina";
	if (direction === "in") return "Entrou na máquina";
	return "Transferência";
}

/** 64966 -> "63 KB"; 4970051 -> "4,7 MB". Base 1024, uma casa decimal a partir de MB. */
export function formatBytes(bytes: number | null): string {
	if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "—";
	if (bytes < 1024) return `${bytes} B`;
	const kb = bytes / 1024;
	if (kb < 1024) return `${Math.round(kb)} KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb.toFixed(1).replace(".", ",")} MB`;
	return `${(mb / 1024).toFixed(1).replace(".", ",")} GB`;
}

/** Só o nome do arquivo (sem a pasta), para a linha recolhida. */
export function fileName(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : path;
}

export const STATUS_LABEL: Record<SessionStatus, string> = {
	concluida: "Concluída",
	aberta: "Aberta",
	bloqueada: "Bloqueada",
	tentativa: "Tentativa",
};

/** O que cada status quer dizer (tooltip). */
export const STATUS_HINT: Record<SessionStatus, string> = {
	concluida: "Entrou e saiu.",
	aberta: "Entrou e ainda não saiu (ou o aviso de saída não chegou).",
	bloqueada: "Errou a senha várias vezes e o RustDesk bloqueou.",
	tentativa: "Pediu conexão e não entrou (desistiu ou foi recusado).",
};

export const SESSION_STATUSES: readonly SessionStatus[] = ["concluida", "aberta", "bloqueada", "tentativa"];

const AUTH_LABEL: Record<number, string> = {
	1: "Aceito por clique",
	2: "Senha temporária",
	3: "Senha permanente",
	4: "Troca de lados",
};

const CONN_TYPE_LABEL: Record<number, string> = {
	0: "Controle remoto",
	1: "Arquivos",
	2: "Port forward",
	3: "Câmera",
	4: "Terminal",
};

const ALARM_LABEL: Record<number, string> = {
	1: "Mais de 30 senhas erradas do mesmo IP (IP bloqueado até o serviço reiniciar)",
	2: "Mais de 6 senhas erradas em 1 minuto (bloqueio de 1 minuto)",
};

export function authLabel(value: number | null): string {
	return value === null ? "—" : (AUTH_LABEL[value] ?? `Método ${value}`);
}

export function connTypeLabel(value: number | null): string {
	return value === null ? "—" : (CONN_TYPE_LABEL[value] ?? `Tipo ${value}`);
}

export function alarmLabel(value: number | null): string {
	return value === null ? "Alarme" : (ALARM_LABEL[value] ?? `Alarme ${value}`);
}

/** Quem acessou: nome do computador (se conhecido), senão o nome no RustDesk, senão o ID. */
export function peerLabel(s: Pick<RemoteSession, "peer_hostname" | "peer_name" | "peer_id">): string {
	return s.peer_hostname ?? s.peer_name ?? s.peer_id ?? "desconhecido";
}

/** Máquina acessada: nome se conhecido, senão o ID do RustDesk. */
export function machineLabel(s: { machine_name: string | null; machine_id: string | null }): string {
	return s.machine_name ?? s.machine_id ?? "—";
}

/** Aberta há mais que isso = provavelmente o aviso de saída se perdeu. */
export const STALE_OPEN_MS = 12 * 60 * 60 * 1000;

/// <summary>
/// Duração em ms: do início ao fim; aberta = até agora; sem fim e sem entrada (tentativa,
/// bloqueada sem close) = null.
/// </summary>
export function sessionDurationMs(s: RemoteSession, now: Date): number | null {
	const start = Date.parse(s.started_at);
	if (Number.isNaN(start)) return null;
	if (s.ended_at) {
		const end = Date.parse(s.ended_at);
		return Number.isNaN(end) ? null : Math.max(0, end - start);
	}
	if (s.status === "aberta" && s.authenticated_at) return Math.max(0, now.getTime() - start);
	return null;
}

/** "agora", "45 s", "4 min 48 s", "2 h 05 min", "3 d 4 h". */
export function formatDuration(ms: number | null): string {
	if (ms === null) return "—";
	const seconds = Math.round(ms / 1000);
	if (seconds < 1) return "agora";
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		const s = seconds % 60;
		return s === 0 ? `${minutes} min` : `${minutes} min ${s} s`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
	return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** Aberta há tanto tempo que provavelmente o fechamento não foi avisado. */
export function isStaleOpen(s: RemoteSession, now: Date): boolean {
	if (s.status !== "aberta") return false;
	const start = Date.parse(s.started_at);
	return !Number.isNaN(start) && now.getTime() - start > STALE_OPEN_MS;
}

/** Máquina sem sinal (sysinfo chega a cada ~2 min) há mais que isso = desligada ou sem RustDesk. */
export const MACHINE_OFFLINE_MS = 10 * 60 * 1000;

export function isMachineOnline(m: Pick<RemoteMachine, "last_sysinfo_at">, now: Date): boolean {
	if (!m.last_sysinfo_at) return false;
	const t = Date.parse(m.last_sysinfo_at);
	return !Number.isNaN(t) && now.getTime() - t <= MACHINE_OFFLINE_MS;
}

// ---------------------------------------------------------------------------------------------
// Decisões do hbbs (Portão Optare). Fase 1 = modo de OBSERVAÇÃO: o RustDesk registra o que
// barraria, mas deixa a conexão passar. Só "BARRADO" (fase 2, desligada) é bloqueio de verdade.
// ---------------------------------------------------------------------------------------------

export type DecisionVerdict = "PERMITIDO" | "BARRARIA" | "BARRADO";

export interface RemoteDecision {
	/** `id` do Portão (a ordem de chegada). */
	id: number;
	decided_at: string;
	/** Vem como o Portão mandou; use `verdictLabel` (um valor novo não pode quebrar a tela). */
	verdict: string;
	blocked: boolean;
	/** "punch" (direta) ou "relay" (pelo relé). */
	kind: string | null;
	/** Máquina de DESTINO. */
	machine_id: string | null;
	machine_name: string | null;
	machine_is_test: boolean;
	/** ip:porta de quem pediu, como veio. */
	origin: string | null;
	/** Só o IP público de quem pediu (não o da máquina de destino). */
	origin_ip: string | null;
	/** Funcionário; null = token não reconhecido. */
	person: string | null;
	reason: string | null;
	/** Sessão que a decisão gerou (o conn_open logo depois); null ou ausente = nenhuma casou. */
	session?: DecisionSession | null;
}

export interface DecisionSession {
	started_at: string;
	status: SessionStatus;
	conn_id: number;
}

export interface DecisionsResponse {
	days: number;
	decisions: RemoteDecision[];
	counts: Record<string, number>;
	truncated: boolean;
}

export const DECISION_VERDICTS: readonly DecisionVerdict[] = ["BARRARIA", "PERMITIDO", "BARRADO"];

const VERDICT_LABEL: Record<string, string> = {
	PERMITIDO: "Permitido",
	BARRARIA: "Seria barrado",
	BARRADO: "Barrado",
};

/** O que cada veredito quer dizer (tooltip): "seria barrado" NÃO é bloqueio. */
export const VERDICT_HINT: Record<DecisionVerdict, string> = {
	PERMITIDO: "O hbbs permitiria a conexão.",
	BARRARIA: "O hbbs registrou que barraria, mas a conexão PASSOU (modo de observação).",
	BARRADO: "O hbbs barrou a conexão (fase 2).",
};

const KIND_LABEL: Record<string, string> = {
	punch: "Direta",
	relay: "Pelo relé",
};

export function verdictLabel(verdict: string): string {
	return VERDICT_LABEL[verdict] ?? verdict;
}

export function verdictHint(verdict: string): string | undefined {
	return (VERDICT_HINT as Record<string, string>)[verdict];
}

export interface Notice {
	readonly title: string;
	readonly body: string;
}

/// <summary>
/// Aviso fixo da aba Decisões, num lugar só: trocar AQUI quando o bloqueio (fase 2) for ligado no
/// Portão. Texto combinado com o Portão em 08/12/2026, sem citar causas que mudam com o tempo.
/// </summary>
export const DECISIONS_NOTICE: Notice = {
	title: "Modo de observação (fase 1): nada foi bloqueado.",
	body: "“Seria barrado” mostra o que o hbbs barraria com o bloqueio ligado.",
};

/// <summary>
/// Aviso que a aba mostra. Se o período tiver algum "Barrado" (bloqueio de verdade), a frase
/// "nada foi bloqueado" seria falsa: o aviso muda em vez de mentir, mesmo que ninguém tenha
/// atualizado `DECISIONS_NOTICE` quando a fase 2 for ligada.
/// </summary>
export function decisionsNotice(hasRealBlock: boolean): Notice {
	if (!hasRealBlock) return DECISIONS_NOTICE;
	return {
		title: "Há conexões barradas neste período.",
		body: "“Barrado” é bloqueio de verdade. “Seria barrado” continua sendo só registro: a conexão passou.",
	};
}

/** Motivos que o Portão manda sem acento: os conhecidos ganham a grafia da tela, os outros passam como vieram. */
const REASON_LABEL: Record<string, string> = {
	"sem permissao para a maquina": "sem permissão para a máquina",
	"sem login no rustdesk": "sem login no RustDesk",
	"maquina fora do catalogo": "máquina fora do catálogo",
	"pulse sem resposta ha tempo demais": "Pulse sem resposta há tempo demais",
	"arquivo invalido": "arquivo inválido",
};

export function reasonLabel(reason: string): string {
	return REASON_LABEL[reason.trim().toLowerCase()] ?? reason;
}

/** Chips de veredito: só os que têm registro no período (ou o selecionado). A tela não promete casos que ainda não existem. */
export function visibleVerdicts(counts: Readonly<Record<string, number>> | undefined, active: string): DecisionVerdict[] {
	return DECISION_VERDICTS.filter((v) => (counts?.[v] ?? 0) > 0 || v === active);
}

export function kindLabel(kind: string | null): string {
	return kind === null ? "—" : (KIND_LABEL[kind] ?? kind);
}

/** Bloqueio de verdade: só o veredito BARRADO (o campo `blocked` não decide sozinho). */
export function isRealBlock(d: Pick<RemoteDecision, "verdict">): boolean {
	return d.verdict === "BARRADO";
}

/** Para escolher o veredito de um grupo: o mais grave vence. Valor desconhecido fica no meio. */
const VERDICT_SEVERITY: Record<string, number> = { PERMITIDO: 0, BARRARIA: 2, BARRADO: 3 };
const UNKNOWN_SEVERITY = 1;

function severity(verdict: string): number {
	return VERDICT_SEVERITY[verdict] ?? UNKNOWN_SEVERITY;
}

export interface DecisionGroup {
	key: string;
	/** A mais recente do grupo. */
	decided_at: string;
	machine_id: string | null;
	machine_name: string | null;
	machine_is_test: boolean;
	origin_ip: string | null;
	person: string | null;
	/** O veredito mais grave do grupo. */
	verdict: string;
	/** Tipos de conexão vistos (uma tentativa pode gerar direta e relé). */
	kinds: string[];
	/** Motivos distintos, na ordem em que aparecem. */
	reasons: string[];
	/** A primeira sessão casada entre as linhas do grupo (null = nenhuma). */
	session: DecisionSession | null;
	rows: RemoteDecision[];
}

const MINUTE_MS = 60_000;

/// <summary>
/// Junta as linhas de uma mesma tentativa: mesma máquina de destino, mesmo IP de origem (sem a
/// porta) e mesmo minuto. Uma tentativa pode gerar "direta" e "relé"; agrupar deixa a lista mais
/// limpa SEM perder linhas (`rows` guarda todas). Entrada: da mais nova para a mais antiga (a ordem
/// da API); a saída mantém essa ordem. Data inválida não agrupa (a linha fica sozinha).
/// </summary>
export function groupDecisions(decisions: readonly RemoteDecision[]): DecisionGroup[] {
	const groups = new Map<string, DecisionGroup>();
	for (const d of decisions) {
		const time = Date.parse(d.decided_at);
		const bucket = Number.isNaN(time) ? `id-${d.id}` : String(Math.floor(time / MINUTE_MS));
		const key = `${d.machine_id ?? "?"}|${d.origin_ip ?? "?"}|${bucket}`;
		const existing = groups.get(key);
		if (!existing) {
			groups.set(key, {
				key,
				decided_at: d.decided_at,
				machine_id: d.machine_id,
				machine_name: d.machine_name,
				machine_is_test: d.machine_is_test,
				origin_ip: d.origin_ip,
				person: d.person,
				verdict: d.verdict,
				kinds: d.kind ? [d.kind] : [],
				reasons: d.reason ? [d.reason] : [],
				session: d.session ?? null,
				rows: [d],
			});
			continue;
		}
		existing.rows.push(d);
		if (severity(d.verdict) > severity(existing.verdict)) existing.verdict = d.verdict;
		if (d.kind && !existing.kinds.includes(d.kind)) existing.kinds.push(d.kind);
		if (d.reason && !existing.reasons.includes(d.reason)) existing.reasons.push(d.reason);
		if (!existing.person && d.person) existing.person = d.person;
		if (!existing.session && d.session) existing.session = d.session;
	}
	return [...groups.values()];
}

/** Contato do Portão: heartbeat a cada ~15 s, até ~95 s de atraso com a leitura de 1 min. Online = 3 min (sugestão do Portão, para não piscar). */
export const PORTAO_CONTACT_ONLINE_MS = 3 * 60 * 1000;

export type SignalSource = "receptor" | "portao";

export interface MachineSignal {
	at: string;
	source: SignalSource;
	online: boolean;
}

/// <summary>
/// Último sinal da máquina, entre as duas fontes: sysinfo do receptor antigo (online se nos
/// últimos 10 min) e `ultimoContatoEm` do Portão (online se nos últimos 3 min). Fica com o MAIS
/// RECENTE. `relatoEm` não entra (não é heartbeat). null = nenhuma fonte sabe.
/// </summary>
export function machineSignal(
	m: Pick<RemoteMachine, "last_sysinfo_at" | "portao_last_contact_at">,
	now: Date,
): MachineSignal | null {
	const candidates: { at: string; source: SignalSource; limit: number }[] = [];
	if (m.last_sysinfo_at) candidates.push({ at: m.last_sysinfo_at, source: "receptor", limit: MACHINE_OFFLINE_MS });
	if (m.portao_last_contact_at) candidates.push({ at: m.portao_last_contact_at, source: "portao", limit: PORTAO_CONTACT_ONLINE_MS });
	let best: { at: string; source: SignalSource; limit: number; t: number } | null = null;
	for (const c of candidates) {
		const t = Date.parse(c.at);
		if (Number.isNaN(t)) continue;
		if (!best || t > best.t) best = { ...c, t };
	}
	if (!best) return null;
	return { at: best.at, source: best.source, online: now.getTime() - best.t <= best.limit };
}

// ---------------------------------------------------------------------------------------------
// Painel (RustDesk > Painel): números de cada subpágina, calculados aqui para a tela só desenhar.
// ---------------------------------------------------------------------------------------------

export interface RemoteSummaryInput {
	/** /sessions?days=7 */
	sessions: SessionsResponse | null;
	/** /decisions?days=7 */
	decisions: DecisionsResponse | null;
	/** /files?days=7 */
	files: FilesResponse | null;
	/** /alarms?days=30 */
	alarms: RemoteAlarm[] | null;
	machines: RemoteMachine[] | null;
}

export interface RemoteSummary {
	/** null = ainda sem dados daquela fonte (a tela mostra "—", não zero). */
	sessionsToday: number | null;
	sessions7d: number | null;
	/** Abertas agora, sem as "sem encerramento" (aberta há mais de 12 h). */
	openNow: RemoteSession[];
	recent: RemoteSession[];
	wouldBlock7d: number | null;
	blocked7d: number | null;
	filesOut7d: number | null;
	filesIn7d: number | null;
	bytesOut7d: number | null;
	alarms30d: number | null;
	machinesOnline: number | null;
	machinesTotal: number | null;
}

export const RECENT_SESSIONS = 5;

/// <summary>
/// Resumo do Painel. "Hoje" é o dia local do navegador. Máquinas de teste ficam fora da contagem
/// de máquinas (as outras listas já vêm sem elas da API).
/// </summary>
export function remoteSummary(input: RemoteSummaryInput, now: Date): RemoteSummary {
	const startOfDay = new Date(now);
	startOfDay.setHours(0, 0, 0, 0);
	const sessions = input.sessions?.sessions ?? null;
	const files = input.files?.files ?? null;
	const machines = input.machines?.filter((m) => !m.is_test) ?? null;
	const out = files?.filter((f) => f.direction === "out") ?? null;
	return {
		sessionsToday: sessions ? sessions.filter((s) => Date.parse(s.started_at) >= startOfDay.getTime()).length : null,
		sessions7d: input.sessions ? SESSION_STATUSES.reduce((sum, st) => sum + input.sessions!.counts[st], 0) : null,
		openNow: sessions ? sessions.filter((s) => s.status === "aberta" && !isStaleOpen(s, now)) : [],
		recent: sessions ? sessions.slice(0, RECENT_SESSIONS) : [],
		wouldBlock7d: input.decisions ? (input.decisions.counts.BARRARIA ?? 0) : null,
		blocked7d: input.decisions ? (input.decisions.counts.BARRADO ?? 0) : null,
		filesOut7d: out ? out.length : null,
		filesIn7d: files ? files.filter((f) => f.direction === "in").length : null,
		bytesOut7d: out ? out.reduce((sum, f) => sum + (f.total_bytes ?? 0), 0) : null,
		alarms30d: input.alarms ? input.alarms.length : null,
		machinesOnline: machines ? machines.filter((m) => machineSignal(m, now)?.online).length : null,
		machinesTotal: machines ? machines.length : null,
	};
}
