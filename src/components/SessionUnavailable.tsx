// ─── SessionUnavailable ───────────────────────────────────────────────────────

interface SessionUnavailableProps {
	/** Refaz a verificação da sessão. */
	onRetry: () => void;
}

/**
 * Tela cheia mostrada quando a verificação inicial da sessão falha porque o
 * servidor não respondeu (timeout, rede ou 5xx). Sem ela o usuário ficava
 * preso no preloader ou era mandado ao login sem saber que o problema era o
 * servidor.
 */
export function SessionUnavailable({ onRetry }: SessionUnavailableProps) {
	return (
		<div
			role="alert"
			style={{
				height: "100vh",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				backgroundColor: "var(--background)",
				padding: 16,
			}}
		>
			<div
				style={{
					maxWidth: 380,
					display: "flex",
					flexDirection: "column",
					alignItems: "center",
					gap: 12,
					textAlign: "center",
				}}
			>
				<span
					style={{
						fontSize: 18,
						fontWeight: 700,
						color: "var(--foreground)",
					}}
				>
					Não foi possível verificar a sessão
				</span>
				<span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>
					O servidor do LogDash não respondeu. Costuma ser uma falha momentânea
					de rede ou do banco de dados.
				</span>
				<button
					type="button"
					onClick={onRetry}
					style={{
						marginTop: 6,
						padding: "9px 18px",
						borderRadius: 7,
						border: "none",
						backgroundColor: "var(--primary)",
						color: "var(--primary-foreground)",
						fontSize: 14,
						fontWeight: 600,
						fontFamily: "inherit",
						cursor: "pointer",
					}}
				>
					Tentar de novo
				</button>
			</div>
		</div>
	);
}
