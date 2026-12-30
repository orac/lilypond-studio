import * as assert from 'assert';
import * as path from 'path';
import { describeExecutable } from '../diagnosticsCommand';
import { requireInstalls } from './lilypondInstalls';

suite('Diagnostics report: executable', () => {
	const [install] = requireInstalls();
	const originalPath = process.env.PATH ?? '';

	teardown(() => {
		process.env.PATH = originalPath;
	});

	test('a full path that exists is present', () => {
		assert.strictEqual(
			describeExecutable('Executable', install.executablePath),
			`Executable: ${install.executablePath} (present)`
		);
	});

	test('a bare name is reported with where it was found on PATH', () => {
		process.env.PATH = path.dirname(install.executablePath) + path.delimiter + originalPath;
		assert.strictEqual(
			describeExecutable('Executable', 'lilypond'),
			`Executable: lilypond (found at ${install.executablePath})`
		);
	});

	test('a bare name that is not on PATH is missing', () => {
		process.env.PATH = '';
		assert.match(describeExecutable('Executable', 'lilypond'), /^Executable: lilypond \(MISSING: .*PATH\)$/);
	});

	test('a path that does not exist is missing', () => {
		const absent = path.join(install.root, 'no-such-directory', 'lilypond');
		assert.ok(describeExecutable('Executable', absent).startsWith(`Executable: ${absent} (MISSING`));
	});
});
