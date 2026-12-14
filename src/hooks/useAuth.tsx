// src/hooks/useAuth.tsx
import {
	createContext,
	useCallback,
	useState,
	useEffect,
	useContext,
	type ReactNode,
} from "react";
import { loadApiConfig } from "../lib/storage/logPaths";

// ── Tipos ─────────────────────────────────────────────────────────────────────

type AuthCredentials = {
	username: string;
	password: string;
};

/**
 * Resultado do login. "unavailable" separa servidor fora do ar/lento (timeout,
 * rede, 5xx) de credencial errada: sem isso a tela dizia "senha inválida"
 * quando na verdade o servidor nao respondeu.
 */
export type LoginResult = "ok" | "invalid" | "unavailable";

type AuthContextValue = {
	isAuthenticated: boolean;
	isInitializing: boolean;
	/** true quando a verificação inicial da sessão falhou por servidor indisponível. */
	sessionCheckFailed: boolean;
	retrySessionCheck: () => void;
	login: (credentials: AuthCredentials) => Promise<LoginResult>;
	logout: () => Promise<void>;
};

// ── Estado de módulo ──────────────────────────────────────────────────────────

let accessToken: string | null = null;
let onSessionExpired: (() => void) | null = null;

/**
 * Tempo maximo de espera por login/refresh. Sem limite, uma API que aceita a
 * conexao e nao responde (banco travado, pool esgotado) deixava a tela em
 * "Verificando sessão…" para sempre.
 */
const AUTH_TIMEOUT_MS = 10_000;

/**
 * Ultima chamada de login/refresh falhou por indisponibilidade (timeout, rede
 * ou 5xx) e nao por recusa (401/400). Estado de modulo, como o accessToken:
 * requestAccessToken continua devolvendo string | null para nao mudar o
 * contrato do authorizedFetch.
 */
let lastRequestUnavailable = false;

/**
 * Deduplicação de refresh concorrente.
 *
 * Sem isso, N chamadas simultâneas que tomam 401 (comum: useProgressiveLogs
 * dispara 3 fetches em paralelo, useSiteData mais 3) cada uma tenta seu
 * próprio /api/auth/refresh. Como o refresh token é rotacionado a cada uso
 * (o antigo é revogado assim que um novo é emitido), a segunda chamada em
 * diante bate num token já revogado pelo primeiro — corrida real, não
 * hipotética, foi o que aconteceu no F5 que você testou.
 *
 * Com isFlightRefresh: a primeira chamada inicia o refresh de verdade;
 * todas as outras que chegam enquanto ele está em andamento recebem a
 * MESMA Promise, em vez de disparar uma chamada de rede própria.
 */
let inFlightRefresh: Promise<string | null> | null = null;

// eslint-disable-next-line react-refresh/only-export-components -- arquivo mistura Provider (componente) com hook/utils; separar tocaria import em varios arquivos so pra manter o Fast Refresh, nao vale o risco agora
export function getAuthToken(): string | null {
	return accessToken;
}

async function requestAccessToken(
	credentials?: AuthCredentials,
): Promise<string | null> {
	const { api } = loadApiConfig();
	const url = credentials ? `${api}/api/auth/login` : `${api}/api/auth/refresh`;

	try {
		const response = await fetch(url, {
			method: "POST",
			credentials: "include",
			headers: credentials ? { "Content-Type": "application/json" } : undefined,
			body: credentials ? JSON.stringify(credentials) : undefined,
			signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
		});
		lastRequestUnavailable = response.status >= 500;

		if (!response.ok) {
			accessToken = null;
			return null;
		}

		const data = (await response.json()) as { token: string };
		accessToken = data.token;
		return accessToken;
	} catch {
		// timeout (AbortError), falha de rede ou JSON invalido
		lastRequestUnavailable = true;
		accessToken = null;
		return null;
	}
}

/**
 * Ponto único de refresh — usado tanto pela reidratação inicial quanto
 * pelo retry automático do authorizedFetch. Garante uma chamada de rede
 * por vez, não uma por chamador.
 */
function refreshAccessToken(): Promise<string | null> {
	if (inFlightRefresh) return inFlightRefresh;

	inFlightRefresh = requestAccessToken().finally(() => {
		inFlightRefresh = null;
	});

	return inFlightRefresh;
}

// eslint-disable-next-line react-refresh/only-export-components -- arquivo mistura Provider (componente) com hook/utils; separar tocaria import em varios arquivos so pra manter o Fast Refresh, nao vale o risco agora
export async function authorizedFetch(
	input: string,
	init: RequestInit = {},
): Promise<Response> {
	const doFetch = (token: string | null) =>
		fetch(input, {
			...init,
			headers: {
				...(init.headers ?? {}),
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
		});

	let response = await doFetch(accessToken);

	if (response.status === 401) {
		const newToken = await refreshAccessToken();
		if (newToken) {
			response = await doFetch(newToken);
		} else {
			onSessionExpired?.();
		}
	}

	return response;
}

// ── Context ───────────────────────────────────────────────────────────────────

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
	const [isAuthenticated, setIsAuthenticated] = useState(false);
	const [isInitializing, setIsInitializing] = useState(true);
	const [sessionCheckFailed, setSessionCheckFailed] = useState(false);

	useEffect(() => {
		onSessionExpired = () => setIsAuthenticated(false);
		return () => {
			onSessionExpired = null;
		};
	}, []);

	const runSessionCheck = useCallback(() => {
		refreshAccessToken()
			.then((token) => {
				setIsAuthenticated(token !== null);
				setSessionCheckFailed(token === null && lastRequestUnavailable);
			})
			.finally(() => setIsInitializing(false));
	}, []);

	const retrySessionCheck = useCallback(() => {
		setSessionCheckFailed(false);
		setIsInitializing(true);
		runSessionCheck();
	}, [runSessionCheck]);

	useEffect(() => {
		runSessionCheck();
	}, [runSessionCheck]);

	const login = useCallback(
		async (credentials: AuthCredentials): Promise<LoginResult> => {
			const token = await requestAccessToken(credentials);
			setIsAuthenticated(token !== null);
			if (token !== null) return "ok";
			return lastRequestUnavailable ? "unavailable" : "invalid";
		},
		[],
	);

	const logout = useCallback(async () => {
		const { api } = loadApiConfig();
		accessToken = null;
		setIsAuthenticated(false);
		try {
			await fetch(`${api}/api/auth/logout`, {
				method: "POST",
				credentials: "include",
			});
		} catch {
			// idem: falha de rede no logout não deveria travar o usuário logado
		}
	}, []);

	return (
		<AuthContext.Provider
			value={{
				isAuthenticated,
				isInitializing,
				sessionCheckFailed,
				retrySessionCheck,
				login,
				logout,
			}}
		>
			{children}
		</AuthContext.Provider>
	);
}

// eslint-disable-next-line react-refresh/only-export-components -- arquivo mistura Provider (componente) com hook/utils; separar tocaria import em varios arquivos so pra manter o Fast Refresh, nao vale o risco agora
export function useAuth() {
	const ctx = useContext(AuthContext);
	if (!ctx) throw new Error("useAuth must be used within <AuthProvider>");
	return ctx;
}
