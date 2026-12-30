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
		const configureExecutablePath = (value: string | undefined) => config().update('executablePath', value, vscode.ConfigurationTarget.Global);
		const originalPath = process.env.PATH ?? '';
		let originalExecutablePath: string | undefined;
		let scratchDir: string;

		suiteSetup(() => {
			originalExecutablePath = config().inspect<string>('executablePath')?.globalValue;
		});

		setup(() => {
			scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lilypond-studio-convert-ly-'));
			LilyPondInstallation.resetForTesting();
		});

		teardown(() => {
			LilyPondInstallation.resetForTesting();
			process.env.PATH = originalPath;
			fs.rmSync(scratchDir, { recursive: true, force: true });
		});

		suiteTeardown(async () => {
			await configureExecutablePath(originalExecutablePath);
		});

		/** Detects LilyPond from the current settings and PATH, and checks that the files shipped alongside it can be found and used. */
		async function assertInstallationIsUsable(): Promise<void> {
			const file = path.join(scratchDir, 'old score.ly');
			fs.writeFileSync(file, '\\version "2.18.0"\n{ c\'4 }\n');

			const installation = await LilyPondInstallation.ensureInitialized();
			assert.ok(installation, 'Should detect the installation');
			await installation.runConvertLy(file);

			const upgraded = fs.readFileSync(file, 'utf-8');
			assert.ok(upgraded.includes(`\\version "${install.version}"`), `Should be upgraded to ${install.version}, got: ${upgraded}`);

			const wordsFile = installation.getWordsFilePath();
			assert.ok(wordsFile && fs.existsSync(wordsFile), `Should find the installation's word list, looked at ${wordsFile}`);
		}

		test('upgrades a file when the executable path is configured', async () => {
			await configureExecutablePath(install.executablePath);
			await assertInstallationIsUsable();
		});

		test('upgrades a file when LilyPond is found on PATH', async () => {
			await configureExecutablePath(undefined);
			process.env.PATH = path.dirname(install.executablePath) + path.delimiter + originalPath;
			await assertInstallationIsUsable();
		});

		test('upgrades a file when PATH holds only a symlink to LilyPond', async function () {
			if (process.platform === 'win32') {
				// Creating a symlink needs elevation or developer mode.
				this.skip();
			}

			const linkDir = path.join(scratchDir, 'bin');
			fs.mkdirSync(linkDir);
			fs.symlinkSync(install.executablePath, path.join(linkDir, 'lilypond'));

			await configureExecutablePath(undefined);
			process.env.PATH = linkDir + path.delimiter + originalPath;
			await assertInstallationIsUsable();
		});
	});
}
