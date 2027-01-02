import assert from 'node:assert/strict'
import { test } from 'node:test'
import { markdownToHtml } from '../src/utils/markdown'

test('inline code preserves literal Markdown and escaped HTML', () => {
    assert.equal(
        markdownToHtml('Example: `**literal** [ref](https://example.org) <tag>`.'),
        '<p>Example: <code>**literal** [ref](https://example.org) &lt;tag&gt;</code>.</p>',
    )
})

test('link URLs stay unchanged by emphasis and link labels can be formatted', () => {
    assert.equal(
        markdownToHtml('[*Source*](https://example.org/a*b*c?x=1&y=2)'),
        '<p><a href="https://example.org/a*b*c?x=1&amp;y=2" target="_blank" rel="noopener noreferrer"><em>Source</em></a></p>',
    )
})

test('emphasis surrounding code or links preserves supported formatting', () => {
    assert.equal(
        markdownToHtml('**[Source](https://example.org)** and *`value`*'),
        '<p><strong><a href="https://example.org" target="_blank" rel="noopener noreferrer">Source</a></strong> and <em><code>value</code></em></p>',
    )
})

test('plain text, headings, lists and fenced code remain escaped', () => {
    const input = '# Results\n\n- **First**\n- <sample>\n\n```\n**raw** & <code>\n```'
    assert.equal(
        markdownToHtml(input),
        '<h1>Results</h1><ul><li><strong>First</strong></li><li>&lt;sample&gt;</li></ul><pre><code>**raw** &amp; &lt;code&gt;</code></pre>',
    )
})

test('unsupported link schemes are rendered as text', () => {
    assert.equal(markdownToHtml('[local](file:///tmp/example)'), '<p>[local](file:///tmp/example)</p>')
})

test('quotes and ampersands in ordinary text remain escaped', () => {
    assert.equal(
        markdownToHtml('"two" & \'three\' < four'),
        '<p>&quot;two&quot; &amp; &#39;three&#39; &lt; four</p>',
    )
})

test('asterisks inside a code span do not close surrounding emphasis', () => {
    assert.equal(
        markdownToHtml('*Use `a*b` here*'),
        '<p><em>Use <code>a*b</code> here</em></p>',
    )
    assert.equal(
        markdownToHtml('*foo`*`'),
        '<p>*foo<code>*</code></p>',
    )
})
