import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export function backupDatabaseFile(dbPath: string): string | null {
	if (!dbPath || dbPath === ":memory:") return null;

	const stamp = new Date().toISOString().replaceAll(":", "-");
	const backupDir = join(dirname(dbPath), "backups");
	mkdirSync(backupDir, { recursive: true });
	const destination = join(backupDir, `personality-${stamp}.sqlite`);
	copyFileSync(dbPath, destination);
	return destination;
}
