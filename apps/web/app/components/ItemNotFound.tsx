/**
 * The "item cannot be found" page (archive.org's wording and layout), rendered by `notFound()` so it
 * is served with a real HTTP 404. Used for an identifier that does not exist AND for one the viewer
 * may not see (private) — the two are deliberately indistinguishable.
 */
export function ItemNotFound() {
  return (
    <main className="content content-flush">
      <div className="container">
        <div className="item-error">
          <p>The item you have requested had an error:</p>
          <pre>Item cannot be found.</pre>
          <p>which prevents us from displaying this page.</p>
          <p className="item-error-why">
            Items may be taken down for various reasons, including by decision of the uploader or due
            to a violation of the Terms of Use.
          </p>
        </div>
      </div>
    </main>
  );
}
