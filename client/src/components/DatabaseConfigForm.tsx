import { useState, useEffect, useRef } from "react";
import { Textarea } from "@/components/ui/textarea";
import {
	Download,
	Play,
	Eye,
	EyeOff,
	Loader2,
	HelpCircle,
	X,
	Copy,
	ShieldAlert,
	SlidersHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import { motion, AnimatePresence } from "framer-motion";
import { Uploader } from './ui/uploader';
import { CheckBox } from './ui/checkbox';
import { TableSelectionModal } from './TableSelectionModal';
import { ReplaceTablesDialog } from './ReplaceTablesDialog';
import { ConnectionTest, IConnectionResult } from './ConnectionTest';
import { Dialog } from './ui/dialog';
import { clearJobConfigs } from "@/lib/jobConfig";
import { cn } from "@/lib/utils";
import { DatabaseMode, IBrowseConfig, IBrowserConnectionPayload, ICopyConfig, IDownloadConfig, IFirebaseConfig, IReplacedObjects } from "@/types/browser";
import { trackTelemetry } from "@/lib/telemetry";
import api from "@/lib/api";

interface IDatabaseConfigFormProps {
	dbType: string;
	onStartCopy: (config: ICopyConfig) => void | Promise<void>;
	onStartDownload: (config: IDownloadConfig) => void | Promise<void>;
	onStartBrowse?: (config: IBrowseConfig) => void | Promise<void>;
}

type FirebaseMode = 'rtdb' | 'firestore';
type DatabaseType = IBrowserConnectionPayload['dbType'];

interface IVerifyResponse {
	success?: boolean;
	message?: string;
	detail?: string;
	errorCode?: string;
	error?: string;
}

const getPlaceholder = (dbType: string): string => {
	switch (dbType) {
		case 'mongodb': return 'mongodb+srv://user:pass@cluster.host/dbname';
		case 'postgres': return 'postgresql://user:pass@host:5432/dbname';
		case 'mysql': return 'mysql://user:pass@host:3306/dbname';
		case 'redis': return 'redis://:pass@host:6379/0';
		case 'firebase': return 'https://<databaseid>.firebaseio.com';
		default: return 'connection string';
	}
};

const validateUri = (uri: string, dbType: string): boolean => {
	const patterns: Record<string, RegExp> = {
		mongodb: /^mongodb(\+srv)?:\/\//,
		postgres: /^postgres(ql)?:\/\//,
		mysql: /^mysql:\/\//,
		redis: /^rediss?:\/\//,
		firebase: /^https:\/\/([a-z0-9-]+)(\.[a-z0-9-]+)?\.(firebaseio\.com|firebasedatabase\.app)(\/.*)?$/i,
	};
	const pattern = patterns[dbType];
	return pattern ? pattern.test(uri) : false;
};

const getOverwriteNotice = (dbType: string, firebaseMode: FirebaseMode): string => {
	switch (dbType) {
		case 'postgres':
			return 'Destination tables with the same name are deleted and created again from the source, and so are views and functions. Anything else in the destination that uses them may be deleted. You see a list before it starts.';
		case 'mysql':
			return 'Destination tables, views, functions and procedures with the same name are deleted and created again from the source.';
		case 'redis':
			return 'Destination keys with the same name are overwritten.';
		case 'firebase':
			return firebaseMode === 'firestore'
				? 'Destination documents with the same path are overwritten.'
				: 'Destination data under the same top-level path is overwritten.';
		default:
			return 'Documents already in the destination are left as they are.';
	}
};

// Resolves to null when the destination could not be checked.
const findReplacedObjects = async (dbType: string, config: ICopyConfig): Promise<IReplacedObjects | null> => {
	try {
		const response = await api.post<IReplacedObjects>('/migrate/replaced-objects', {
			dbType,
			sourceUri: config.sourceUri,
			targetUri: config.targetUri,
			selectedObjects: config.selectedObjects,
		});
		return response.data;
	} catch {
		return null;
	}
};

const DRAFT_KEY = (dbType: string) => `db_mover_draft_${dbType}`;

interface IDraftData {
	mode: DatabaseMode;
	sourceUri: string;
	targetUri: string;
	isPartialEnabled?: boolean;
	selectedObjects?: string[];
	selectionSource?: string;
}

const loadDraft = (dbType: string): IDraftData | null => {
	try {
		const raw = sessionStorage.getItem(DRAFT_KEY(dbType));
		return raw ? JSON.parse(raw) : null;
	} catch { return null; }
};

const saveDraft = (dbType: string, data: IDraftData) => {
	try { sessionStorage.setItem(DRAFT_KEY(dbType), JSON.stringify(data)); } catch { }
};

const clearDraft = (dbType: string) => {
	try {
		sessionStorage.removeItem(DRAFT_KEY(dbType));
		sessionStorage.removeItem(`browser_credentials_${dbType}`);
	} catch { }
};

const DB_NAMES: Record<string, string> = {
	mongodb: 'MongoDB', postgres: 'PostgreSQL', mysql: 'MySQL', redis: 'Redis', firebase: 'Firebase',
};

function GuideModal({ dbType, onClose }: { dbType: string; onClose: () => void }) {
	const ipSteps: { service: string; path: string }[] = [
		{ service: 'MongoDB Atlas', path: 'Security → Network Access → Add IP Address' },
		{ service: 'Supabase', path: 'Project Settings → Database → Network Restrictions' },
		{ service: 'PlanetScale', path: 'Settings → Passwords → IP Restrictions' },
		{ service: 'Upstash Redis', path: 'Console → Details → Allow All Regions' },
		{ service: 'Railway / Render', path: 'Usually open by default — check your service docs' },
	];

	const formatExamples: Record<string, string> = {
		mongodb: 'mongodb+srv://user:pass@cluster.host/dbname',
		postgres: 'postgresql://user:pass@host:5432/dbname',
		mysql: 'mysql://user:pass@host:3306/dbname',
		redis: 'redis://:password@host:6379/0',
		firebase: 'https://<database-id>.firebaseio.com',
	};

	return (
		<Dialog labelledBy="guide-title" onClose={onClose} className="max-w-lg overflow-hidden">
			<div className="flex items-center justify-between px-6 py-4 border-b border-[var(--landing-border)]">
				<h2 id="guide-title" className="font-semibold text-[var(--landing-text)]">How DB Mover works</h2>
				<button type="button" onClick={onClose} aria-label="Close" className="text-[var(--landing-subtle)] hover:text-[var(--landing-text)] transition-colors">
					<X className="h-4 w-4" />
				</button>
			</div>

			<div className="p-6 space-y-6 max-h-[70vh] overflow-y-auto">
				{/* Steps */}
				<div className="space-y-3">
					{[
						{ n: '1', title: 'Pick your database', body: 'Select the engine you want to copy or export. You\'ve already done this.' },
						{ n: '2', title: 'Paste your connection string', body: 'For Copy: paste both source and destination URIs. For Download: only the source is needed.' },
						{ n: '3', title: 'Hit run', body: 'DB Mover reads the source and writes to the destination or to a zip. Watch live logs as it runs.' },
					].map(({ n, title, body }) => (
						<div key={n} className="flex gap-4">
							<span className="shrink-0 text-xs font-bold text-[var(--landing-accent)] mt-0.5">{n}</span>
							<div>
								<p className="text-sm font-medium text-[var(--landing-text)]">{title}</p>
								<p className="text-sm text-[var(--landing-muted)] mt-0.5">{body}</p>
							</div>
						</div>
					))}
				</div>

				<div className="h-px bg-[var(--landing-border)]" />

				{/* IP Allowlist */}
				<div className="space-y-3">
					<div className="flex items-center gap-2">
						<ShieldAlert className="h-4 w-4 text-[var(--landing-accent)]" />
						<p className="text-sm font-semibold text-[var(--landing-text)]">IP allowlist — most common issue</p>
					</div>
					<p className="text-sm text-[var(--landing-muted)] leading-relaxed">
						Cloud databases block outside connections by default. Before running, whitelist the server IP in your provider's network settings — or temporarily allow <span className="font-mono text-[var(--landing-code)]">0.0.0.0/0</span>.
					</p>
					<div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] divide-y divide-[var(--landing-border)]">
						{ipSteps.map(({ service, path }) => (
							<div key={service} className="px-4 py-3">
								<p className="text-xs font-medium text-[var(--landing-text)]">{service}</p>
								<p className="text-xs text-[var(--landing-subtle)] mt-0.5">{path}</p>
							</div>
						))}
					</div>
				</div>

				<div className="h-px bg-[var(--landing-border)]" />

				{/* Connection string format */}
				<div className="space-y-2">
					<p className="text-sm font-semibold text-[var(--landing-text)]">
						{DB_NAMES[dbType] || 'Database'} connection string format
					</p>
					<div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] px-4 py-3">
						<p className="font-mono text-xs text-[var(--landing-code)] break-all">
							{formatExamples[dbType] || formatExamples.mongodb}
						</p>
					</div>
					<p className="text-xs text-[var(--landing-subtle)]">
						Find this in your hosting provider's connection details or dashboard.
					</p>
				</div>
			</div>
		</Dialog>
	);
}

export function DatabaseConfigForm({ dbType, onStartCopy, onStartDownload, onStartBrowse }: IDatabaseConfigFormProps) {
	const [mode, setMode] = useState<DatabaseMode>(() => loadDraft(dbType)?.mode ?? 'copy');
	const [sourceUri, setSourceUri] = useState(() => loadDraft(dbType)?.sourceUri ?? '');
	const [targetUri, setTargetUri] = useState(() => loadDraft(dbType)?.targetUri ?? '');
	const [isPartialEnabled, setIsPartialEnabled] = useState<boolean>(() => loadDraft(dbType)?.isPartialEnabled ?? false);
	const [selectedObjects, setSelectedObjects] = useState<string[]>(() => loadDraft(dbType)?.selectedObjects ?? []);
	// Which source the selection was picked against, so a selection left over from a
	// different database is caught on submit rather than filtering away every object.
	const [selectionSource, setSelectionSource] = useState<string>(() => loadDraft(dbType)?.selectionSource ?? '');
	const [showTableModal, setShowTableModal] = useState(false);
	const submitRef = useRef<HTMLButtonElement>(null);
	const [pendingCopy, setPendingCopy] = useState<{ config: ICopyConfig; replaced: IReplacedObjects | null } | null>(null);
	const [loading, setLoading] = useState(false);
	const [verifying, setVerifying] = useState(false);
	const [connectionResults, setConnectionResults] = useState<IConnectionResult[]>([]);
	const testRunRef = useRef(0);
	const [showSource, setShowSource] = useState(false);
	const [showTarget, setShowTarget] = useState(false);
	const [showGuide, setShowGuide] = useState(false);
	const [hasDraft, setHasDraft] = useState(() => {
		const d = loadDraft(dbType);
		return !!(d?.sourceUri || d?.targetUri || d?.selectedObjects?.length);
	});

	const [firebaseSourceConfig, setFirebaseSourceConfig] = useState<IFirebaseConfig | null>(null);
	const [firebaseTargetConfig, setFirebaseTargetConfig] = useState<IFirebaseConfig | null>(null);
	const [firebaseSourceError, setFirebaseSourceError] = useState<string | null>(null);
	const [firebaseTargetError, setFirebaseTargetError] = useState<string | null>(null);
	const [firebaseMode, setFirebaseMode] = useState<FirebaseMode>('rtdb');

	// Identifies the database a selection belongs to. Firestore has no source URI, so
	// it falls back to the service account's project.
	const currentSelectionSource =
		dbType === 'firebase' && firebaseMode === 'firestore'
			? `firestore:${firebaseSourceConfig?.projectId ?? ''}`
			: `${dbType}:${sourceUri}`;

	const handleFirebaseFile = async (e: React.ChangeEvent<HTMLInputElement>, type: string) => {
		if (type === 'source') setFirebaseSourceError(null);
		else setFirebaseTargetError(null);

		const file = e.target.files?.[0];
		if (!file) return;

		if (file.type !== 'application/json') {
			if (type === 'upload-source') setFirebaseSourceError('Only JSON files are allowed');
			else setFirebaseTargetError('Only JSON files are allowed');
			return;
		}

		if (file.size > 50 * 1024) {
			if (type === 'upload-source') setFirebaseSourceError('File too large (max 50KB)');
			else setFirebaseTargetError('File too large (max 50KB)');
			return;
		}

		try {
			const text = await file.text();
			let json: Record<string, unknown>;
			try {
				const parsed = JSON.parse(text) as unknown;
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					throw new Error('Invalid JSON format');
				}
				json = parsed as Record<string, unknown>;
			} catch { throw new Error('Invalid JSON format'); }

			const requiredFields = ['project_id', 'private_key', 'client_email'];
			for (const field of requiredFields) {
				if (!json[field] || typeof json[field] !== 'string')
					throw new Error(`Missing or invalid field: ${field}`);
			}
			const projectId = json.project_id as string;
			const privateKey = json.private_key as string;
			const clientEmail = json.client_email as string;
			if (!privateKey.includes('BEGIN PRIVATE KEY')) throw new Error('Invalid private key format');
			if (!clientEmail.includes('@')) throw new Error('Invalid client email');

			const normalized = {
				projectId,
				clientEmail,
				privateKey,
			};
			if (type === 'upload-source') setFirebaseSourceConfig(normalized);
			else setFirebaseTargetConfig(normalized);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : 'Invalid Firebase credentials';
			if (type === 'upload-source') { setFirebaseSourceConfig(null); setFirebaseSourceError(message); }
			else { setFirebaseTargetConfig(null); setFirebaseTargetError(message); }
		}
	};

	useEffect(() => {
		if (sourceUri || targetUri || isPartialEnabled || selectedObjects.length > 0) {
			saveDraft(dbType, { mode, sourceUri, targetUri, isPartialEnabled, selectedObjects, selectionSource });
			setHasDraft(true);
		} else {
			clearDraft(dbType);
			setHasDraft(false);
		}
	}, [dbType, mode, sourceUri, targetUri, isPartialEnabled, selectedObjects, selectionSource]);

	const handleClearDraft = () => {
		setSourceUri(''); setTargetUri('');
		setFirebaseSourceConfig(null); setFirebaseTargetConfig(null);
		setFirebaseSourceError(null); setFirebaseTargetError(null);
		setMode('copy'); setFirebaseMode('rtdb');
		setIsPartialEnabled(false); setSelectedObjects([]); setSelectionSource('');
		clearDraft(dbType); clearJobConfigs(); setHasDraft(false);
	};

	useEffect(() => {
		// A result only describes the details it was run with.
		testRunRef.current += 1;
		setConnectionResults([]);
		setVerifying(false);
	}, [mode, sourceUri, targetUri, firebaseMode, firebaseSourceConfig, firebaseTargetConfig]);

	const testConnection = async (
		side: IConnectionResult['side'],
		uri: string,
		credent: IFirebaseConfig | null,
	): Promise<IConnectionResult> => {
		const fail = (message: string, detail?: string) => ({ side, isConnected: false, message, detail });
		if (dbType === 'firebase' && !credent) return fail('Upload the service account JSON first.');
		if (dbType !== 'firebase' || firebaseMode === 'rtdb') {
			if (!uri.trim()) return fail('Paste a connection string first.');
			if (!validateUri(uri, dbType)) return fail(`This is not a valid ${DB_NAMES[dbType] ?? dbType} connection string.`);
		}

		const telemetry = { databaseType: dbType as DatabaseType };
		try {
			const { data } = await api.post<IVerifyResponse>(
				'/migrate/verify',
				{ uri, dbType, credent: credent ?? undefined, firebaseType: firebaseMode },
				{ validateStatus: () => true },
			);
			trackTelemetry(data.success ? 'connection_verified' : 'connection_verification_failed', telemetry);
			if (data.success) return { side, isConnected: true, message: 'Connected.' };
			// The server only gets as far as looking for the database once the login is accepted.
			const isCreatedByCopy = side === 'Destination' && (dbType === 'postgres' || dbType === 'mysql');
			if (isCreatedByCopy && data.errorCode === 'database_not_found') {
				return { side, isConnected: true, message: 'Connected. The database does not exist yet, so the copy will try to create it.' };
			}
			return fail(data.message ?? data.error ?? 'The connection could not be tested.', data.detail);
		} catch {
			trackTelemetry('connection_verification_failed', telemetry);
			return fail('DB Mover itself did not answer. Check that its server is running.');
		}
	};

	const handleVerifyConnection = async () => {
		const run = ++testRunRef.current;
		setConnectionResults([]);
		setVerifying(true);
		const results = await Promise.all([
			testConnection('Source', sourceUri, firebaseSourceConfig),
			...(mode === 'copy' ? [testConnection('Destination', targetUri, firebaseTargetConfig)] : []),
		]);
		if (run !== testRunRef.current) return;
		setConnectionResults(results);
		setVerifying(false);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		setLoading(true);
		try {
			if (dbType === 'firebase' && firebaseMode === 'rtdb') {
				if (!validateUri(sourceUri, dbType)) {
					toast.error('Invalid source URL', { description: 'Check your RTDB URL format.' });
					setLoading(false); return;
				}
				const urlProjectId = sourceUri.match(/https:\/\/([a-z0-9-]+)/i)?.[1];
				if (firebaseSourceConfig && urlProjectId && !urlProjectId.startsWith(firebaseSourceConfig.projectId)) {
					toast.error('Project mismatch', { description: `URL doesn't match project ${firebaseSourceConfig.projectId}` });
					setLoading(false); return;
				}
			}

			// A selection carried over from another database would filter away every object
			// and either fail the job or, worse, look like a deliberate subset. Make the
			// user re-pick instead of guessing what they meant.
			if (isPartialEnabled && selectedObjects.length > 0 && selectionSource !== currentSelectionSource) {
				toast.error('Selection is out of date', {
					description: 'The source changed after these items were selected. Re-open Selective Transfer and choose again.',
				});
				setLoading(false); return;
			}

			const effectiveSelectedObjects =
				isPartialEnabled && selectedObjects.length > 0 ? selectedObjects : undefined;

			if (mode === 'copy') {
				if (sourceUri === targetUri && sourceUri !== '' && dbType !== 'firebase') {
					toast.error('Same source and destination', { description: 'Source and destination URIs must be different.' });
					setLoading(false); return;
				}
				if (dbType === 'firebase') {
					if (!firebaseSourceConfig || !firebaseTargetConfig) {
						toast.error('Missing credentials', { description: 'Upload both Firebase Service Account JSON files.' });
						setLoading(false); return;
					}
					if (firebaseMode === 'rtdb' && !validateUri(targetUri, dbType)) {
						toast.error('Invalid destination URL', { description: 'Check your target RTDB URL format.' });
						setLoading(false); return;
					}
					const targetUrlId = targetUri.match(/https:\/\/([a-z0-9-]+)/i)?.[1];
					if (firebaseTargetConfig && targetUrlId && !targetUrlId.startsWith(firebaseTargetConfig.projectId)) {
						toast.error('Project mismatch', { description: `Target URL doesn't match project ${firebaseTargetConfig.projectId}` });
						setLoading(false); return;
					}
					if (firebaseSourceConfig?.projectId === firebaseTargetConfig?.projectId) {
						toast.error('Same project', { description: 'Source and destination Firebase projects must be different.' });
						setLoading(false); return;
					}
				}
				const config: ICopyConfig = {
					sourceUri,
					targetUri,
					firebaseType: firebaseMode,
					sourceCredent: firebaseSourceConfig,
					targetCredent: firebaseTargetConfig,
					selectedObjects: effectiveSelectedObjects,
				};
				if (dbType === 'postgres' || dbType === 'mysql') {
					const replaced = await findReplacedObjects(dbType, config);
					if (!replaced || replaced.tables.length > 0 || replaced.definitions.length > 0 || replaced.lost.length > 0) {
						setPendingCopy({ config, replaced });
						return;
					}
				}
				await onStartCopy(config);
			} else if (mode === 'download') {
				if (dbType === 'firebase' && !firebaseSourceConfig) {
					toast.error('Missing credentials', { description: 'Upload your Firebase Service Account JSON.' });
					setLoading(false); return;
				}
				await onStartDownload({
					sourceUri,
					credent: firebaseSourceConfig,
					type: firebaseMode,
					selectedObjects: effectiveSelectedObjects,
				});
			} else if (mode === 'browse') {
				if (dbType === 'firebase' && !firebaseSourceConfig) {
					toast.error('Missing credentials', { description: 'Upload your Firebase Service Account JSON.' });
					setLoading(false); return;
				}
				if (onStartBrowse) {
					await onStartBrowse({ sourceUri, credent: firebaseSourceConfig, type: firebaseMode });
				} else {
					toast.error('Browse mode not supported yet.');
				}
			}
		} catch (err) {
			console.error(err);
		} finally {
			setLoading(false);
		}
	};

	const handleConfirmReplace = async () => {
		if (!pendingCopy) return;
		setPendingCopy(null);
		setLoading(true);
		try {
			await onStartCopy(pendingCopy.config);
		} finally {
			setLoading(false);
		}
	};

	const FileUploader = ({ id, error, config }: { id: string; error: string | null; config: IFirebaseConfig | null }) => {
		if (dbType === 'firebase')
			return <Uploader id={id} handleFirebaseFile={handleFirebaseFile} firebaseError={error} firebaseConfig={config} />;
		return null;
	};

	const options: { value: FirebaseMode; label: string }[] = [
		{ value: 'rtdb', label: 'Realtime DB' },
		{ value: 'firestore', label: 'Firestore' },
	];

	return (
		<>
			{showGuide && <GuideModal dbType={dbType} onClose={() => setShowGuide(false)} />}

			<motion.div
				initial={{ opacity: 0, y: 10 }}
				animate={{ opacity: 1, y: 0 }}
				className="w-full max-w-xl mx-auto"
			>
				{/* Header */}
				<div className="mb-8 flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0">
						<h1 className="text-3xl sm:text-4xl font-bold text-[var(--landing-text)] break-words">
							Configure {DB_NAMES[dbType] || dbType}
						</h1>
						<p className="mt-2 text-base text-[var(--landing-muted)]">
							Paste your connection strings below to get started.
						</p>
					</div>
					<button
						type="button"
						onClick={() => setShowGuide(true)}
						className="flex shrink-0 items-center gap-1.5 mt-1 text-sm font-medium text-[var(--landing-subtle)] hover:text-[var(--landing-accent)] transition-colors"
					>
						<HelpCircle className="h-4 w-4" />
						How it works
					</button>
				</div>

				{/* Session notice */}
				<div className="mb-6 flex items-center justify-between rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-5 py-4">
					<p className="text-sm text-[var(--landing-muted)]">
						Credentials are stored in your session only and cleared on tab close.
					</p>
					{hasDraft && (
						<button
							type="button"
							onClick={handleClearDraft}
							className="ml-3 shrink-0 text-sm font-medium text-[var(--landing-accent)]/70 hover:text-[var(--landing-accent)] transition-colors"
						>
							Clear saved
						</button>
					)}
				</div>

				<div className="mb-8 flex rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-1">
					{(['copy', 'download', 'browse'] as const).map((m) => (
						<button
							key={m}
							type="button"
							aria-pressed={mode === m}
							onClick={() => {
								setMode(m);
								trackTelemetry("mode_selected", {
									databaseType: dbType as "mongodb" | "postgres" | "mysql" | "redis" | "firebase",
									mode: m === "browse" ? "browser" : m,
								});
							}}
							className={cn(
								"flex-1 flex items-center justify-center gap-2 rounded-xl py-3 text-base font-medium transition-all duration-200",
								mode === m
									? "bg-[var(--landing-accent)] text-[var(--landing-accent-text)]"
									: "text-[var(--landing-subtle)] hover:text-[var(--landing-text)]"
							)}
						>
							{m === 'copy' ? <Copy className="h-3.5 w-3.5" /> : m === 'download' ? <Download className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
							{m === 'copy' ? 'Copy' : m === 'download' ? 'Download' : 'Browse'}
						</button>
					))}
				</div>

				<form onSubmit={handleSubmit} className="space-y-5">
					{dbType === 'firebase' && (
						<CheckBox
							options={options}
							firebaseMode={firebaseMode}
							onClick={(val) => {
								setFirebaseMode(val);
								setSourceUri('');
								setTargetUri('');
							}}
							activeColor='var(--landing-accent)'
							inactiveColor='[var(--landing-card)]'
							textColor='[var(--landing-text)]'
							indicatorColor='var(--landing-accent)'
						/>)}
					{/* Source */}
					<div className="space-y-2">
						<label htmlFor={firebaseMode === 'rtdb' ? 'source-uri' : 'upload-source'} className="text-sm font-semibold uppercase tracking-widest text-[var(--landing-subtle)]">
							Source
						</label>
						<div className="space-y-3">
							{firebaseMode === 'rtdb' && (
								<div className="relative">
									{/* Use Textarea for source connection string to allow wrapping and more space */}
									<Textarea
										id="source-uri"
										placeholder={getPlaceholder(dbType)}
										value={sourceUri}
										onChange={(e) => setSourceUri(e.target.value)}
										autoComplete="off"
										data-lpignore="true"
										required
										style={!showSource ? { WebkitTextSecurity: 'disc' } as React.CSSProperties : undefined}
										className="min-h-[104px] py-3 text-base rounded-xl border-[var(--landing-border)] bg-[var(--landing-card)] text-[var(--landing-text)] placeholder:text-[var(--landing-subtle)] pr-10 focus-visible:ring-1 focus-visible:ring-[var(--landing-accent)] focus-visible:ring-offset-0 focus-visible:border-[var(--landing-accent)] resize-none"
									/>
									<button
										type="button"
										className="absolute right-3 top-3 text-[var(--landing-subtle)] hover:text-[var(--landing-muted)] transition-colors"
										onClick={() => setShowSource(!showSource)}
										aria-label={showSource ? "Hide the source connection string" : "Show the source connection string"}
									>
										{showSource ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
									</button>
								</div>
							)}
							<FileUploader id="upload-source" error={firebaseSourceError} config={firebaseSourceConfig} />
						</div>
					</div>

					{/* Selective Transfer Toggle */}
					{(mode === 'copy' || mode === 'download') && (
						<div className="space-y-2 pt-1">
							<div className="flex items-center justify-between p-3.5 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)]">
								<div className="flex items-center gap-3">
									<div className={cn(
										"p-2 rounded-lg transition-colors",
										isPartialEnabled
											? "bg-[var(--landing-accent)]/15 text-[var(--landing-accent)]"
											: "bg-[var(--landing-bg)] text-[var(--landing-subtle)]"
									)}>
										<SlidersHorizontal className="h-4 w-4" />
									</div>
									<div>
										<p className="text-sm font-medium text-[var(--landing-text)]">
											Selective Transfer
										</p>
										<p className="text-xs text-[var(--landing-subtle)]">
											{isPartialEnabled && selectedObjects.length > 0
												? `${selectedObjects.length} items selected for transfer`
												: "Include or exclude specific tables / collections"}
										</p>
									</div>
								</div>

								<div className="flex items-center gap-2">
									{isPartialEnabled && selectedObjects.length > 0 && (
										<button
											type="button"
											onClick={() => {
												if (!sourceUri && !(dbType === 'firebase' && firebaseSourceConfig)) {
													toast.error("Enter source details first to inspect tables");
													return;
												}
												setShowTableModal(true);
											}}
											className="text-xs font-semibold text-[var(--landing-accent)] hover:underline px-2 py-1"
										>
											Edit ({selectedObjects.length})
										</button>
									)}
									<button
										type="button"
										role="switch"
										aria-checked={isPartialEnabled}
										aria-label="Selective Transfer"
										onClick={() => {
											if (!isPartialEnabled) {
												if (!sourceUri && !(dbType === 'firebase' && firebaseSourceConfig)) {
													toast.error("Enter source details first to inspect tables");
													return;
												}
												// Only open the modal — toggle becomes ON only if the user applies a selection
												setShowTableModal(true);
											} else {
												setIsPartialEnabled(false);
												setSelectedObjects([]);
												setSelectionSource('');
											}
										}}
										className={cn(
											"relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-colors duration-200 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--landing-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--landing-card)]",
											isPartialEnabled ? "bg-[var(--landing-accent)]" : "bg-[var(--landing-border)]"
										)}
									>
										<span
											className={cn(
												"pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out mt-0.5",
												isPartialEnabled ? "translate-x-5" : "translate-x-0.5"
											)}
										/>
									</button>
								</div>
							</div>
						</div>
					)}

					{/* Target — copy mode only */}
					<AnimatePresence>
						{mode === 'copy' && (
							<motion.div
								initial={{ opacity: 0, height: 0 }}
								animate={{ opacity: 1, height: 'auto' }}
								exit={{ opacity: 0, height: 0 }}
								className="space-y-2 overflow-hidden"
							>
								<label htmlFor={firebaseMode === 'rtdb' ? 'target-uri' : 'upload-target'} className="text-sm font-semibold uppercase tracking-widest text-[var(--landing-subtle)]">
									Destination
								</label>
								<div className="space-y-3">
									{firebaseMode === 'rtdb' && (
										<div className="relative">
											{/* Use Textarea for destination connection string to allow wrapping and more space */}
											<Textarea
												id="target-uri"
												placeholder={getPlaceholder(dbType)}
												value={targetUri}
												onChange={(e) => setTargetUri(e.target.value)}
												autoComplete="off"
												data-lpignore="true"
												required
												style={!showTarget ? { WebkitTextSecurity: 'disc' } as React.CSSProperties : undefined}
												className="min-h-[104px] py-3 text-base rounded-xl border-[var(--landing-border)] bg-[var(--landing-card)] text-[var(--landing-text)] placeholder:text-[var(--landing-subtle)] pr-10 focus-visible:ring-1 focus-visible:ring-[var(--landing-accent)] focus-visible:ring-offset-0 focus-visible:border-[var(--landing-accent)] resize-none"
											/>
											<button
												type="button"
												className="absolute right-3 top-3 text-[var(--landing-subtle)] hover:text-[var(--landing-muted)] transition-colors"
												onClick={() => setShowTarget(!showTarget)}
												aria-label={showTarget ? "Hide the destination connection string" : "Show the destination connection string"}
											>
												{showTarget ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
											</button>
										</div>
									)}
									<FileUploader id="upload-target" error={firebaseTargetError} config={firebaseTargetConfig} />
									<p className="text-sm leading-relaxed text-[var(--landing-muted)]">
										{getOverwriteNotice(dbType, firebaseMode)}
									</p>
								</div>
							</motion.div>
						)}
					</AnimatePresence>

					{/* Download info banner */}
					<AnimatePresence>
						{mode === 'download' && (
							<motion.div
								initial={{ opacity: 0, height: 0 }}
								animate={{ opacity: 1, height: 'auto' }}
								exit={{ opacity: 0, height: 0 }}
								className="overflow-hidden"
							>
								<div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-4 py-3">
									<p className="text-sm text-[var(--landing-muted)] leading-relaxed">
										A compressed <span className="font-mono text-[var(--landing-code)]">.zip</span> of your source data will be downloaded to your device. No destination needed.
									</p>
								</div>
							</motion.div>
						)}
					</AnimatePresence>

					{/* Browse info banner */}
					<AnimatePresence>
						{mode === 'browse' && (
							<motion.div
								initial={{ opacity: 0, height: 0 }}
								animate={{ opacity: 1, height: 'auto' }}
								exit={{ opacity: 0, height: 0 }}
								className="overflow-hidden"
							>
								<div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] px-4 py-3">
									<p className="text-sm text-[var(--landing-muted)] leading-relaxed">
										Explore your database tables and collections directly from your browser.
									</p>
								</div>
							</motion.div>
						)}
					</AnimatePresence>

					<ConnectionTest results={connectionResults} />

					{/* Submit */}
					<button
						type="button"
						onClick={handleVerifyConnection}
						disabled={loading || verifying}
						className="w-full h-13 rounded-xl border border-[var(--landing-border)] text-[var(--landing-text)] text-base font-semibold hover:border-[var(--landing-accent)] transition-colors disabled:opacity-50 flex items-center justify-center gap-2 p-3"
					>
						{verifying ? <><Loader2 className="h-4 w-4 animate-spin" /> Testing…</> : mode === 'copy' ? 'Test both connections' : 'Test connection'}
					</button>
					<button
						ref={submitRef}
						type="submit"
						disabled={loading}
						className="w-full h-13 rounded-xl bg-[var(--landing-accent)] text-[var(--landing-accent-text)] text-base font-semibold hover:bg-[var(--landing-accent-hover)] transition-colors disabled:opacity-50 flex items-center justify-center gap-2 mt-2 p-3"
					>
						{loading ? (
							<><Loader2 className="h-4 w-4 animate-spin" /> Processing…</>
						) : mode === 'copy' ? (
							<><Play className="h-4 w-4 fill-current" /> {isPartialEnabled && selectedObjects.length > 0 ? `Start migration (${selectedObjects.length} selected)` : 'Start migration'}</>
						) : mode === 'download' ? (
							<><Download className="h-4 w-4" /> {isPartialEnabled && selectedObjects.length > 0 ? `Download data (${selectedObjects.length} selected)` : 'Download data'}</>
						) : (
							<><Eye className="h-4 w-4" /> Open Data Browser</>
						)}
					</button>
				</form>
			</motion.div>

			{pendingCopy && (
				<ReplaceTablesDialog
					replaced={pendingCopy.replaced}
					dbType={dbType}
					returnFocusRef={submitRef}
					onCancel={() => setPendingCopy(null)}
					onConfirm={handleConfirmReplace}
				/>
			)}

			<TableSelectionModal
				dbType={dbType}
				sourceUri={sourceUri}
				credent={firebaseSourceConfig}
				firebaseType={firebaseMode}
				isOpen={showTableModal}
				initialSelected={selectedObjects}
				onClose={() => setShowTableModal(false)}
				onApply={(selected) => {
					setSelectedObjects(selected);
					setSelectionSource(currentSelectionSource);
					setIsPartialEnabled(true);
					toast.success(`Selected ${selected.length} items for transfer`);
				}}
			/>
		</>
	);
}
