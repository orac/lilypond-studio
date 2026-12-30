import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { LilyPondInstallation } from '../LilyPondInstallation';
import { requireInstalls } from './lilypondInstalls';

// Where convert-ly lives, and what it takes to run it, differs between the platforms' LilyPond releases. Running the real one is the only check that means the same thing on all of them.
for (const install of requireInstalls()) {
	suite(`convert-ly (LilyPond ${install.version})`, function () {
		// Covers the hooks too: writing a setting, and starting LilyPond and then Python, can each take several seconds on a cold or busy machine.
		this.timeout(60_000);

		const config = () => vscode.workspace.getConfiguration('lilypondStudio');
		let originalExecutablePath: string | undefined;
		let scratchDir: string;

		suiteSetup(async () => {
			scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lilypond-studio-convert-ly-'));
			originalExecutablePath = config().inspect<string>('executablePath')?.globalValue;
			await config().update('executablePath', install.executablePath, vscode.ConfigurationTarget.Global);
			LilyPondInstallation.resetForTesting();
		});

		suiteTeardown(async () => {
			LilyPondInstallation.resetForTesting();
			await config().update('executablePath', originalExecutablePath, vscode.ConfigurationTarget.Global);
			fs.rmSync(scratchDir, { recursive: true, force: true });
		});

		test('upgrades a file to the installed version', async () => {
			const file = path.join(scratchDir, 'old score.ly');
			fs.writeFileSync(file, '\\version "2.18.0"\n{ c\'4 }\n');

			const installation = await LilyPondInstallation.ensureInitialized();
			assert.ok(installation, `Should detect the installation at ${install.executablePath}`);
			await installation.runConvertLy(file);

			const upgraded = fs.readFileSync(file, 'utf-8');
			assert.ok(upgraded.includes(`\\version "${install.version}"`), `Should be upgraded to ${install.version}, got: ${upgraded}`);
		});
	});
}
