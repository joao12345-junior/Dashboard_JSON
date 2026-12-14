// src/App.tsx
import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth, AuthProvider } from "./hooks/useAuth";
import { ThemeProvider } from "./hooks/useTheme";
import { LoginPage } from "./pages/Login";
import { useProgressiveLogs } from "./hooks/useProgressiveLogs";
import { useFileUpload } from "./hooks/useFileUpload";
import { Toast } from "./components/Toast";
import { useSiteData } from "./features/site/hooks/useSiteData";
import { useNewDataDetector } from "./hooks/useNewDataDetector";
import { useNotificationPreferenceContext } from "./context/NotificationPreferenceContext";
import { notifyNewLogs } from "./lib/notifyNewLogs";
import { formatLoadedToast } from "./lib/loadStatus";

import { HomePage } from "./features/home/HomePage";
import { ProcessDashboard } from "./features/backup/BackupDashboard";
import { ProcessList } from "./features/backup/BackupList";
import { WindowsDashboard } from "./features/windows-event/WindowsDashboard";
import { WindowsList } from "./features/windows-event/WindowsList";
import { SiteDashboard } from "./features/site/SiteDashboard";
import { SiteList } from "./features/site/SiteList";
import { Settings } from "./features/settings/settingsPage";
import { NetworkEventsPage } from "./features/network/NetworkEventsPage";
import { NetworkClientsPage } from "./features/network/NetworkClientsPage";
import { NetworkDevicesPage } from "./features/network/NetworkDevicesPage";
import { NetworkTopologyPage } from "./features/network/NetworkTopologyPage";
import { NetworkDashboardPage } from "./features/network/NetworkDashboardPage";
import { RemoteAccessPage } from "./features/remote-access/RemoteAccessPage";
import { AppDashboard } from "./features/app-logs/AppDashboard";
import { AppList } from "./features/app-logs/AppList";
import { useAppPrograms, type AppProgramsState } from "./features/app-logs/useAppPrograms";
import { useSystemHealth, type SystemHealthState } from "./features/system/useSystemHealth";

import type {
	LoadProgress,
	DebugInfo,
	ApiLoadProgress,
} from "./hooks/useProgressiveLogs";
import type { Log } from "./lib/types/Log";
import { START_STATUS } from "./lib/Variables";
import type { SiteData } from "./features/site/hooks/useSiteData";

import { AppPreloader } from "./components/Loading";
import { SessionUnavailable } from "./components/SessionUnavailable";
import { Sidebar } from "./components/Sidebar";
import { useWindowSize } from "./hooks/useWindowSize";

export type Page =
	| "home"
	| "process-dashboard"
	| "process-list"
	| "windows-dashboard"
	| "windows-list"
	| "site-dashboard"
	| "site-list"
	| "app-dashboard"
	| "app-list"
	| "network-dashboard"
	| "network-events"
	| "network-clients"
	| "network-devices"
	| "network-topology"
	| "remote-dashboard"
	| "remote-sessions"
	| "remote-decisions"
	| "remote-files"
	| "remote-alarms"
	| "remote-machines"
	| "settings";

// ── Persistencia da pagina atual ─────────────────────────────────────────────
//
// O navegador/SO pode descartar a aba (Chrome tab discarding sob pressao de
// memoria) ou suspender o notebook depois de muito tempo parado numa pagina.
// Isso remonta o App do zero, e sem isso o useState<Page> abaixo voltaria
// sempre pra "home" -- de fora parece que "o sistema perdeu a pagina sozinho".
// Guardamos a ultima pagina em sessionStorage (dura so a aba, some ao fechar)
// e restauramos no mount.
const PAGE_STORAGE_KEY = "logdash:lastPage";

const VALID_PAGES: readonly Page[] = [
	"home",
	"process-dashboard",
	"process-list",
	"windows-dashboard",
	"windows-list",
	"site-dashboard",
	"site-list",
	"app-dashboard",
	"app-list",
	"network-dashboard",
	"network-events",
	"network-clients",
	"network-devices",
	"network-topology",
	"remote-dashboard",
	"remote-sessions",
	"remote-decisions",
	"remote-files",
	"remote-alarms",
	"remote-machines",
	"settings",
];

function isValidPage(value: string | null): value is Page {
	return value !== null && (VALID_PAGES as readonly string[]).includes(value);
}

function readStoredPage(): Page {
	try {
		const saved = sessionStorage.getItem(PAGE_STORAGE_KEY);
		// "remote-access" virou a seção RustDesk com subpáginas (08/12/2026).
		if (saved === "remote-access") return "remote-dashboard";
		return isValidPage(saved) ? saved : "home";
	} catch {
		// sessionStorage indisponivel (aba anonima com storage bloqueado, etc.)
		return "home";
	}
}

export interface ProcessFilterState {
	message: string;
	date: string;
	start: string;
}

export interface WindowsFilterState {
	message: string;
	date: string;
	criticality: "all" | "High" | "Medium" | "Low";
	provider: string;
	levelLabel: string;
}

export type TypeLog = "debug" | "info" | "aviso" | "erro";
export interface AppFilterState {
	message: string;
	date: string;
	tipo: TypeLog[];
	classe: string;
	programa: string;
}

export interface SharedPageProps {
	logs: Log[];
	staticLogs: Log[];
	manualLogs: Log[];
	siteData: SiteData;
	/** Programas dos Logs Gerais (visibilidade). `logs` já vem sem os ocultos/inativos. */
	appPrograms: AppProgramsState;
	/** Saúde do próprio LogDash (poller, checagem de sites, origens de logs). */
	systemHealth: SystemHealthState;
	progress: LoadProgress;
	apiProgress: ApiLoadProgress;
	debug: DebugInfo;
	reload: () => void;

	/** Calculado uma vez em App.tsx — evita um listener de resize por página. */
	isMobile: boolean;

	fileInputRef: React.RefObject<HTMLInputElement | null>;
	handleChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
	openPicker: () => void;

	onNavigate: (page: Page) => void;

	processFilters: ProcessFilterState;
	onProcessFilterUpdate: (key: keyof ProcessFilterState, value: string) => void;
	onProcessFilterReset: () => void;

	windowsFilters: WindowsFilterState;
	onWindowsFilterUpdate: (key: keyof WindowsFilterState, value: string) => void;
	onWindowsFilterReset: () => void;

	appFilters: AppFilterState;
	onAppFilterUpdate: (key: keyof AppFilterState, value: string) => void;
	onAppFilterReset: () => void;
	onAppTypeToggle: (tipo: TypeLog) => void;
}

const INITIAL_PROCESS_FILTERS: ProcessFilterState = {
	message: "",
	date: "",
	start: START_STATUS.ALL,
};

const INITIAL_WINDOWS_FILTERS: WindowsFilterState = {
	message: "",
	date: "",
	criticality: "all",
	provider: "",
	levelLabel: "",
};

const INITIAL_APP_FILTERS: AppFilterState = {
	message: "",
	date: "",
	tipo: [],
	classe: "",
	programa: "all",
};

function AppContent() {
	const { isAuthenticated, isInitializing, sessionCheckFailed, retrySessionCheck } =
		useAuth();
	const [page, setPage] = useState<Page>(readStoredPage);
	const [toastMessage, setToastMessage] = useState<string | null>(null);
	// Função estável: o Toast reinicia o timer de 4 s a cada mudança dela, e o App
	// renderiza a cada lote carregado — com uma função nova por render o toast nunca sumia.
	const dismissToast = useCallback(() => setToastMessage(null), []);

	const {
		files: logFiles,
		inputRef: fileInputRef,
		handleChange,
		openPicker,
	} = useFileUpload({ mode: "accumulate" });

	const {
		logs,
		staticLogs,
		manualLogs,
		progress,
		apiProgress,
		debug,
		reload,
		fetchNewData,
		fetchError,
	} = useProgressiveLogs(logFiles, isAuthenticated, page);

	// Registro de programas: `logs` abaixo é o bruto; as telas recebem `visibleLogs`.
	const appPrograms = useAppPrograms(isAuthenticated, logs, reload);
	const systemHealth = useSystemHealth(isAuthenticated);

	const siteData = useSiteData();
	const { hasNewData, acknowledge, counts } = useNewDataDetector();
	const { enabled: notificationsEnabled } = useNotificationPreferenceContext();

	// Atualização automática: chegou dado novo (via stream) -> atualiza sozinho,
	// sem intervenção do usuário. O banner de confirmação manual foi removido
	// (decisão de 2026-09-28) -- esse é o único modo que existe agora.
	useEffect(() => {
		if (!hasNewData) return;

		acknowledge();
		fetchNewData();
	}, [hasNewData, acknowledge, fetchNewData]);

	// Dispara notificação nativa quando chega dado novo e o usuário optou por
	// receber notificações. Não dispara no reset (dismiss/acknowledge zera
	// counts para null) por causa do guard `if (!counts) return`.
	useEffect(() => {
		if (!notificationsEnabled) return;
		if (!counts) return;
		if (!Object.values(counts).some((n) => n > 0)) return;

		notifyNewLogs(counts);
	}, [counts, notificationsEnabled]);

	const windowWidth = useWindowSize();
	const isMobile = windowWidth < 768;

	const [processFilters, setProcessFilters] = useState<ProcessFilterState>(
		INITIAL_PROCESS_FILTERS,
	);
	const [windowsFilters, setWindowsFilters] = useState<WindowsFilterState>(
		INITIAL_WINDOWS_FILTERS,
	);
	const [appFilters, setAppFilters] =
		useState<AppFilterState>(INITIAL_APP_FILTERS);

	useEffect(() => {
		try {
			sessionStorage.setItem(PAGE_STORAGE_KEY, page);
		} catch {
			// sessionStorage indisponivel -- degrada graciosamente, sem persistencia
		}
	}, [page]);

	// Falha ao buscar dados novos (rede caiu, backend fora do ar) -- sem isso
	// o usuário nunca saberia que o modo automático parou de atualizar.
	useEffect(() => {
		if (!fetchError) return;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- toast reage à conclusão (com erro) de um fetch assíncrono externo, não é estado derivável durante o render
		setToastMessage(`Falha ao buscar dados novos: ${fetchError}`);
	}, [fetchError]);

	// Fonte estática (JSON): só avisa se de fato carregou algo. Com a fonte
	// estática vazia (o normal hoje), `isDone` vira true na hora com 0 registros e
	// o toast dizia "0 registros carregados" enquanto a API ainda carregava.
	useEffect(() => {
		if (!progress.isDone || debug.totalRecords === 0) return;
		// eslint-disable-next-line react-hooks/set-state-in-effect -- toast e notificacao de conclusao de um evento externo (carregamento assincrono terminou), nao estado derivavel durante o render
		setToastMessage(
			formatLoadedToast(debug.totalRecords, debug.elapsedSeconds),
		);
	}, [progress.isDone, debug.elapsedSeconds, debug.totalRecords]);

	// API: o toast aparece quando a carga da API termina, com a contagem e o
	// tempo reais (medidos aqui, do início ao fim da carga).
	const apiLoadStartRef = useRef<number | null>(null);
	useEffect(() => {
		if (apiProgress.isLoading) {
			apiLoadStartRef.current ??= performance.now();
			return;
		}
		if (!apiProgress.isDone || apiLoadStartRef.current === null) return;
		const seconds = (performance.now() - apiLoadStartRef.current) / 1000;
		apiLoadStartRef.current = null;
		setToastMessage(formatLoadedToast(apiProgress.loadedRecords, seconds));
	}, [apiProgress.isLoading, apiProgress.isDone, apiProgress.loadedRecords]);

	if (isInitializing) return <AppPreloader label="Verificando sessão…" />;
	if (sessionCheckFailed) return <SessionUnavailable onRetry={retrySessionCheck} />;
	if (!isAuthenticated) return <LoginPage />;

	const sharedProps: SharedPageProps = {
		logs: appPrograms.visibleLogs,
		appPrograms,
		systemHealth,
		staticLogs,
		manualLogs,
		siteData,
		progress,
		apiProgress,
		debug,
		reload,
		isMobile,
		fileInputRef,
		handleChange,
		openPicker,
		onNavigate: setPage,

		processFilters,
		onProcessFilterUpdate: (key, value) =>
			setProcessFilters((prev) => ({ ...prev, [key]: value })),
		onProcessFilterReset: () => setProcessFilters(INITIAL_PROCESS_FILTERS),

		windowsFilters,
		onWindowsFilterUpdate: (key, value) =>
			setWindowsFilters((prev) => ({ ...prev, [key]: value })),
		onWindowsFilterReset: () => setWindowsFilters(INITIAL_WINDOWS_FILTERS),

		appFilters,
		onAppFilterUpdate: (key, value) =>
			setAppFilters((prev) =>
				key === "programa"
					? { ...prev, programa: value, classe: "" }
					: { ...prev, [key]: value },
			),
		onAppFilterReset: () => setAppFilters(INITIAL_APP_FILTERS),
		onAppTypeToggle(tipo) {
			setAppFilters((prev) => ({
				...prev,
				tipo: prev.tipo.includes(tipo)
					? prev.tipo.filter((t) => t !== tipo)
					: [...prev.tipo, tipo],
			}));
		},
	};

	function renderPage() {
		switch (page) {
			case "home":
				return <HomePage {...sharedProps} />;
			case "process-dashboard":
				return <ProcessDashboard {...sharedProps} />;
			case "process-list":
				return <ProcessList {...sharedProps} />;
			case "windows-dashboard":
				return <WindowsDashboard {...sharedProps} />;
			case "windows-list":
				return <WindowsList {...sharedProps} />;
			case "site-dashboard":
				return <SiteDashboard {...sharedProps} />;
			case "site-list":
				return <SiteList {...sharedProps} />;
			case "app-dashboard":
				return <AppDashboard {...sharedProps} />;
			case "app-list":
				return <AppList {...sharedProps} />;
			case "network-dashboard":
				return <NetworkDashboardPage {...sharedProps} />;
			case "network-events":
				return <NetworkEventsPage {...sharedProps} />;
			case "network-clients":
				return <NetworkClientsPage {...sharedProps} />;
			case "network-devices":
				return <NetworkDevicesPage {...sharedProps} />;
			case "remote-dashboard":
				return <RemoteAccessPage {...sharedProps} view="dashboard" />;
			case "remote-sessions":
				return <RemoteAccessPage {...sharedProps} view="sessions" />;
			case "remote-decisions":
				return <RemoteAccessPage {...sharedProps} view="decisions" />;
			case "remote-files":
				return <RemoteAccessPage {...sharedProps} view="files" />;
			case "remote-alarms":
				return <RemoteAccessPage {...sharedProps} view="alarms" />;
			case "remote-machines":
				return <RemoteAccessPage {...sharedProps} view="machines" />;
			case "network-topology":
				return <NetworkTopologyPage {...sharedProps} />;
			case "settings":
				return <Settings {...sharedProps} />;
		}
	}

	return (
		<>
			<div
				style={{
					display: "flex",
					height: "100vh",
					overflow: "hidden",
					backgroundColor: "var(--background)",
				}}
			>
				<Sidebar isMobile={isMobile} currentPage={page} onNavigate={setPage} />
				{renderPage()}
			</div>
			<Toast message={toastMessage} onDismiss={dismissToast} />
		</>
	);
}

export default function App() {
	return (
		<ThemeProvider>
			<AuthProvider>
				<AppContent />
			</AuthProvider>
		</ThemeProvider>
	);
}
