import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { useTaskEditor } from 'editferry/react'

test('a React screen can mount before the app supplies its Supabase client', () => {
  function Screen({ client }) {
    const { session, row, editor } = useTaskEditor({ client })
    assert.equal(session, undefined)
    assert.equal(editor, null)
    return row.access
  }
  for (const client of [undefined, null]) {
    assert.equal(renderToStaticMarkup(createElement(Screen, { client })), 'checking')
  }
})
