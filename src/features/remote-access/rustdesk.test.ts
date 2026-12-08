// src/features/remote-access/rustdesk.test.ts
import { describe, expect, it } from "vitest";
import {
	alarmLabel,
	authLabel,
	connTypeLabel,
	decisionsNotice,
	directionLabel,
	fileName,
	formatBytes,
	machineDisplayName,
	machineSignal,
	remoteSummary,
	type RemoteFileTransfer,
	type RemoteMachine,
	machineKindLabel,
	portaoSummary,
	DECISIONS_NOTICE,
	formatDuration,
	groupDecisions,
	reasonLabel,
	verdictHint,
	visibleVerdicts,
	isRealBlock,
	kindLabel,
	verdictLabel,
	type RemoteDecision,
	isMachineOnline,
	isStaleOpen,
	machineLabel,
	peerLabel,
	sessionDurationMs,
	type RemoteSession,
} from "./rustdesk";

function session(overrides: Partial<RemoteSession> = {}): RemoteSession {
	return {
		machine_id: "419304090",
		machine_name: "servweb",
		machine_is_test: false,
		conn_id: 631,
		started_at: "2026-11-27T20:13:47Z",
		authenticated_at: "2026-11-27T20:13:47Z",
		ended_at: "2026-11-27T20:18:35Z",
		peer_id: "234838759",
		peer_name: "Joaov",
		peer_ip: "170.244.220.173",
		peer_hostname: "joao-dell",
		primary_auth: 3,
		conn_type: 0,
		session_id: "14704232641301615989",
		alarm_type: null,
		status: "concluida",
		...overrides,
	};
}

const NOW = new Date("2026-11-27T21:00:00Z");

describe("rótulos", () => {
	it("método, tipo e alarme, com fallback para valor desconhecido", () => {
		expect(authLabel(3)).toBe("Senha permanente");
		expect(authLabel(9)).toBe("Método 9");
		expect(authLabel(null)).toBe("—");
		expect(connTypeLabel(1)).toBe("Arquivos");
		expect(alarmLabel(2)).toContain("6 senhas erradas");
	});

	it("quem acessou: computador, depois nome, depois ID", () => {
		expect(peerLabel(session())).toBe("joao-dell");
		expect(peerLabel(session({ peer_hostname: null }))).toBe("Joaov");
		expect(peerLabel(session({ peer_hostname: null, peer_name: null }))).toBe("234838759");
		expect(peerLabel(session({ peer_hostname: null, peer_name: null, peer_id: null }))).toBe("desconhecido");
		expect(machineLabel({ machine_name: null, machine_id: "28426763" })).toBe("28426763");
	});
});

describe("duração", () => {
	it("concluída: início ao fim", () => {
		expect(formatDuration(sessionDurationMs(session(), NOW))).toBe("4 min 48 s");
	});

	it("aberta com entrada: até agora; tentativa sem fim: sem duração", () => {
		const open = session({ ended_at: null, status: "aberta" });
		expect(sessionDurationMs(open, NOW)).toBe(46 * 60_000 + 13_000);
		const attempt = session({ ended_at: null, authenticated_at: null, status: "tentativa" });
		expect(sessionDurationMs(attempt, NOW)).toBeNull();
	});

	it("formatos", () => {
		expect(formatDuration(null)).toBe("—");
		expect(formatDuration(300)).toBe("agora");
		expect(formatDuration(45_000)).toBe("45 s");
		expect(formatDuration(5 * 60_000)).toBe("5 min");
		expect(formatDuration(125 * 60_000)).toBe("2 h 05 min");
		expect(formatDuration(76 * 3_600_000)).toBe("3 d 4 h");
	});
});

describe("aberta há muito tempo e máquina sem sinal", () => {
	it("aberta há mais de 12 h é suspeita", () => {
		expect(isStaleOpen(session({ status: "aberta", started_at: "2026-11-27T08:00:00Z" }), NOW)).toBe(true);
		expect(isStaleOpen(session({ status: "aberta" }), NOW)).toBe(false);
		expect(isStaleOpen(session({ status: "concluida", started_at: "2026-11-01T00:00:00Z" }), NOW)).toBe(false);
	});

	it("online = sinal nos últimos 10 min", () => {
		expect(isMachineOnline({ last_sysinfo_at: "2026-11-27T20:55:00Z" }, NOW)).toBe(true);
		expect(isMachineOnline({ last_sysinfo_at: "2026-11-27T20:40:00Z" }, NOW)).toBe(false);
		expect(isMachineOnline({ last_sysinfo_at: null }, NOW)).toBe(false);
	});
});

function decision(overrides: Partial<RemoteDecision> = {}): RemoteDecision {
	return {
		id: 1,
		decided_at: "2026-12-08T17:50:12Z",
		verdict: "BARRARIA",
		blocked: false,
		kind: "punch",
		machine_id: "6146190",
		machine_name: "opt004",
		machine_is_test: false,
		origin: "187.39.119.215:51234",
		origin_ip: "187.39.119.215",
		person: null,
		reason: "sem permissao para a maquina",
		...overrides,
	};
}

describe("decisões do hbbs", () => {
	it("'seria barrado' não é bloqueio: só BARRADO é", () => {
		expect(verdictLabel("BARRARIA")).toBe("Seria barrado");
		expect(verdictLabel("PERMITIDO")).toBe("Permitido");
		expect(verdictLabel("BARRADO")).toBe("Barrado");
		expect(verdictLabel("NOVO")).toBe("NOVO");
		expect(isRealBlock(decision())).toBe(false);
		expect(isRealBlock(decision({ verdict: "BARRADO", blocked: true }))).toBe(true);
		// o campo `blocked` sozinho não vira "barrado" na tela
		expect(isRealBlock(decision({ verdict: "BARRARIA", blocked: true }))).toBe(false);
	});

	it("tipo da conexão", () => {
		expect(kindLabel("punch")).toBe("Direta");
		expect(kindLabel("relay")).toBe("Pelo relé");
		expect(kindLabel("x")).toBe("x");
		expect(kindLabel(null)).toBe("—");
	});

	it("agrupa direta + relé da mesma tentativa (máquina, IP sem porta, minuto) sem perder linhas", () => {
		const rows = [
			decision({ id: 3, kind: "relay", decided_at: "2026-12-08T17:50:40Z", origin: "187.39.119.215:60000" }),
			decision({ id: 2, kind: "punch", decided_at: "2026-12-08T17:50:12Z" }),
			decision({ id: 1, kind: "punch", decided_at: "2026-12-08T17:49:59Z" }),
		];
		const groups = groupDecisions(rows);
		expect(groups).toHaveLength(2);
		expect(groups[0].rows.map((r) => r.id)).toEqual([3, 2]);
		expect(groups[0].kinds).toEqual(["relay", "punch"]);
		expect(groups[0].decided_at).toBe("2026-12-08T17:50:40Z");
		expect(groups[1].rows.map((r) => r.id)).toEqual([1]);
		expect(groups.reduce((n, g) => n + g.rows.length, 0)).toBe(3);
	});

	it("não junta máquinas nem origens diferentes", () => {
		const groups = groupDecisions([
			decision({ id: 3 }),
			decision({ id: 2, machine_id: "999" }),
			decision({ id: 1, origin_ip: "10.0.0.9" }),
		]);
		expect(groups).toHaveLength(3);
	});

	it("o veredito do grupo é o mais grave; motivos distintos; pessoa se algum registro tiver", () => {
		const [g] = groupDecisions([
			decision({ id: 3, verdict: "PERMITIDO", reason: null }),
			decision({ id: 2, verdict: "BARRARIA", reason: "maquina fora do catalogo", person: "Diego" }),
			decision({ id: 1, verdict: "BARRARIA", reason: "maquina fora do catalogo" }),
		]);
		expect(g.verdict).toBe("BARRARIA");
		expect(g.reasons).toEqual(["maquina fora do catalogo"]);
		expect(g.person).toBe("Diego");
		const [barrado] = groupDecisions([decision({ id: 2, verdict: "BARRADO" }), decision({ id: 1, verdict: "PERMITIDO" })]);
		expect(barrado.verdict).toBe("BARRADO");
	});

	it("data inválida não agrupa e lista vazia dá vazio", () => {
		expect(groupDecisions([])).toEqual([]);
		expect(groupDecisions([decision({ id: 1, decided_at: "x" }), decision({ id: 2, decided_at: "x" })])).toHaveLength(2);
	});

	it("veredito desconhecido não some", () => {
		const [g] = groupDecisions([decision({ verdict: "NOVO" })]);
		expect(verdictLabel(g.verdict)).toBe("NOVO");
	});
});

describe("aviso, motivos e chips (dados reais de 08/12: 64 decisões, todas BARRARIA e direta)", () => {
	it("aviso de observação vem de um lugar só e não cita o Pulse", () => {
		expect(decisionsNotice(false)).toBe(DECISIONS_NOTICE);
		expect(DECISIONS_NOTICE.title).toBe("Modo de observação (fase 1): nada foi bloqueado.");
		expect(`${DECISIONS_NOTICE.title} ${DECISIONS_NOTICE.body}`).not.toMatch(/pulse/i);
	});

	it("com algum Barrado no período, o aviso não diz que nada foi bloqueado", () => {
		const notice = decisionsNotice(true);
		expect(notice.title).not.toContain("nada foi bloqueado");
		expect(notice.body).toContain("bloqueio de verdade");
	});

	it("motivos reais ganham acento; desconhecido passa como veio", () => {
		expect(reasonLabel("sem login no rustdesk")).toBe("sem login no RustDesk");
		expect(reasonLabel("maquina fora do catalogo")).toBe("máquina fora do catálogo");
		expect(reasonLabel("pulse sem resposta ha tempo demais")).toBe("Pulse sem resposta há tempo demais");
		expect(reasonLabel("arquivo invalido")).toBe("arquivo inválido");
		expect(reasonLabel("sem permissao para a maquina")).toBe("sem permissão para a máquina");
		expect(reasonLabel("motivo novo")).toBe("motivo novo");
	});

	it("só aparecem chips de veredito com registro, ou o selecionado", () => {
		expect(visibleVerdicts({ BARRARIA: 64, PERMITIDO: 0, BARRADO: 0 }, "")).toEqual(["BARRARIA"]);
		expect(visibleVerdicts({ BARRARIA: 64 }, "BARRADO")).toEqual(["BARRARIA", "BARRADO"]);
		expect(visibleVerdicts(undefined, "")).toEqual([]);
	});

	it("dica por veredito, sem quebrar com valor desconhecido", () => {
		expect(verdictHint("BARRARIA")).toContain("PASSOU");
		expect(verdictHint("NOVO")).toBeUndefined();
	});

	it("grupo só com direta não mostra relé", () => {
		const [g] = groupDecisions([decision({ id: 2 }), decision({ id: 1, decided_at: "2026-12-08T17:50:30Z" })]);
		expect(g.kinds).toEqual(["punch"]);
		expect(kindLabel(g.kinds[0])).toBe("Direta");
	});

	it("grupo guarda a sessão casada de qualquer linha", () => {
		const session = { started_at: "2026-12-08T17:50:12.3Z", status: "concluida" as const, conn_id: 1968 };
		const [g] = groupDecisions([decision({ id: 2 }), decision({ id: 1, session })]);
		expect(g.session).toEqual(session);
		const [none] = groupDecisions([decision()]);
		expect(none.session).toBeNull();
	});
});

describe("máquinas do Portão e arquivos", () => {
	const base = { machine_id: "334075397", hostname: null, portao_name: null, portao_computer: null };

	it("nome: receptor antigo, catálogo do Portão, computador, ID", () => {
		expect(machineDisplayName({ ...base, hostname: "opt015", portao_name: "outro" })).toBe("opt015");
		expect(machineDisplayName({ ...base, portao_name: "opt015" })).toBe("opt015");
		expect(machineDisplayName({ ...base, portao_computer: "OPT015" })).toBe("OPT015");
		expect(machineDisplayName(base)).toBe("334075397");
	});

	it("resumo do Portão: tipo, dono e disciplinas como texto (Coringa não vira reserva)", () => {
		expect(portaoSummary({ portao_kind: "catalogada", portao_person: null, portao_disciplines: ["Coringa"] })).toBe("Catalogada · Coringa");
		expect(portaoSummary({ portao_kind: "dispositivo", portao_person: "Diego", portao_disciplines: [] })).toBe(
			"Dispositivo de funcionário · dono: Diego",
		);
		expect(portaoSummary({ portao_kind: null, portao_person: null, portao_disciplines: undefined })).toBeNull();
		expect(machineKindLabel("novo")).toBe("novo");
		expect(machineKindLabel(undefined)).toBeNull();
	});

	it("tamanho e sentido", () => {
		expect(formatBytes(34)).toBe("34 B");
		expect(formatBytes(64966)).toBe("63 KB");
		expect(formatBytes(4970051)).toBe("4,7 MB");
		expect(formatBytes(null)).toBe("—");
		expect(directionLabel("out")).toBe("Saiu da máquina");
		expect(directionLabel("in")).toBe("Entrou na máquina");
		expect(directionLabel(null)).toBe("Transferência");
	});

	it("nome do arquivo sem a pasta", () => {
		expect(fileName("D:\\One\\Projetos\\a.dxf")).toBe("a.dxf");
		expect(fileName("C:/x/b.dwg")).toBe("b.dwg");
		expect(fileName("")).toBe("");
	});
});

describe("sinal da máquina: receptor antigo e contato do Portão", () => {
	const now = new Date("2026-12-08T20:00:00Z");

	it("Portão: online se o contato tem até 3 min", () => {
		expect(machineSignal({ last_sysinfo_at: null, portao_last_contact_at: "2026-12-08T19:57:30Z" }, now)).toEqual({
			at: "2026-12-08T19:57:30Z",
			source: "portao",
			online: true,
		});
		expect(machineSignal({ last_sysinfo_at: null, portao_last_contact_at: "2026-12-08T19:56:30Z" }, now)?.online).toBe(false);
	});

	it("receptor antigo: continua 10 min", () => {
		expect(machineSignal({ last_sysinfo_at: "2026-12-08T19:52:00Z", portao_last_contact_at: null }, now)?.online).toBe(true);
	});

	it("as duas fontes: fica com a mais recente", () => {
		const s = machineSignal({ last_sysinfo_at: "2026-12-08T19:40:00Z", portao_last_contact_at: "2026-12-08T19:59:00Z" }, now);
		expect(s?.source).toBe("portao");
		expect(s?.online).toBe(true);
		// receptor mais recente, mas já velho para o limite dele
		const r = machineSignal({ last_sysinfo_at: "2026-12-08T19:45:00Z", portao_last_contact_at: "2026-12-08T19:30:00Z" }, now);
		expect(r).toEqual({ at: "2026-12-08T19:45:00Z", source: "receptor", online: false });
	});

	it("nenhuma fonte ou data inválida", () => {
		expect(machineSignal({ last_sysinfo_at: null, portao_last_contact_at: undefined }, now)).toBeNull();
		expect(machineSignal({ last_sysinfo_at: "x", portao_last_contact_at: null }, now)).toBeNull();
	});
});

describe("resumo do Painel", () => {
	const now = new Date("2026-12-08T20:00:00Z");
	const sessions = {
		days: 7,
		sessions: [
			session({ started_at: "2026-12-08T19:50:00Z", status: "aberta", ended_at: null }),
			session({ started_at: "2026-12-08T18:00:00Z" }),
			session({ started_at: "2026-12-05T10:00:00Z", status: "aberta", ended_at: null }), // sem encerramento
		],
		counts: { concluida: 1, aberta: 2, bloqueada: 0, tentativa: 0 },
		truncated: false,
	};
	const file = (direction: "out" | "in", total_bytes: number): RemoteFileTransfer => ({
		received_at: "2026-12-08T12:00:00Z", machine_id: "1", machine_name: null, machine_is_test: false, conn_id: 1,
		direction, count: 1, total_bytes, peer_id: null, peer_name: null, peer_ip: null, items: [],
	});
	const machine = (over: Partial<RemoteMachine>): RemoteMachine => ({
		machine_id: "1", hostname: null, username: null, last_username: null, os: null, version: null, memory: null,
		source_ip: null, is_test: false, first_seen_at: null, last_sysinfo_at: null, sessions_30d: 0, blocked_30d: 0,
		last_session_at: null, ...over,
	});

	it("conta cada fonte e separa abertas de verdade", () => {
		const r = remoteSummary(
			{
				sessions,
				decisions: { days: 7, decisions: [], counts: { BARRARIA: 64 }, truncated: false },
				files: { days: 7, files: [file("out", 100), file("out", 50), file("in", 10)], truncated: false },
				alarms: [],
				machines: [
					machine({ machine_id: "a", portao_last_contact_at: "2026-12-08T19:59:00Z" }),
					machine({ machine_id: "b", last_sysinfo_at: "2026-12-08T10:00:00Z" }),
					machine({ machine_id: "t", is_test: true, portao_last_contact_at: "2026-12-08T19:59:00Z" }),
				],
			},
			now,
		);
		expect(r.sessions7d).toBe(3);
		expect(r.openNow).toHaveLength(1);
		expect(r.recent).toHaveLength(3);
		expect([r.wouldBlock7d, r.blocked7d]).toEqual([64, 0]);
		expect([r.filesOut7d, r.filesIn7d, r.bytesOut7d]).toEqual([2, 1, 150]);
		expect(r.alarms30d).toBe(0);
		expect([r.machinesOnline, r.machinesTotal]).toEqual([1, 2]);
	});

	it("sem dados é null, não zero", () => {
		const r = remoteSummary({ sessions: null, decisions: null, files: null, alarms: null, machines: null }, now);
		expect([r.sessionsToday, r.sessions7d, r.wouldBlock7d, r.filesOut7d, r.alarms30d, r.machinesTotal]).toEqual([
			null, null, null, null, null, null,
		]);
		expect(r.openNow).toEqual([]);
	});
});
