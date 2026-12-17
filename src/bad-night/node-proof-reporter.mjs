// Node's reporter runs outside the test worker. Suite/file load errors are not assertions.
export default async function* report(events) {
  for await (const { type, data } of events) {
    if (!['test:pass', 'test:fail'].includes(type) || data.details?.type === 'suite') continue;
    const cause = data.details?.error?.cause;
    yield JSON.stringify({ file: data.file, line: data.line, name: data.name,
      status: data.skip || data.todo ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed',
      assertion: cause?.code === 'ERR_ASSERTION' || cause?.name === 'AssertionError' }) + '\n';
  }
}
