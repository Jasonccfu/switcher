export interface UsageWindow {
	label: string;
	usedPercent: number;
	resetAt?: number;
}

export type AccountUsage = (
	| {
		status: 'ready';
		windows: UsageWindow[];
		updatedAt: number;
		plan?: string;
		source?: 'live' | 'session';
	}
	| { status: 'unavailable'; message: string; plan?: string }
) & { accountName?: string };
