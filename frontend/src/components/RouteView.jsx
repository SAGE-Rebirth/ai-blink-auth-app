import { useState } from 'react';
import { resolveRouteComponent } from '../routes';

/**
 * Renders the screen for a route, choosing between the already-loaded module and
 * the lazy wrapper exactly once per mount. Re-reading the choice on every render
 * would swap the component's identity the moment its chunk finished loading, and
 * React would remount the screen and throw away whatever the user had typed.
 */
const RouteView = ({ path }) => {
  const [Screen] = useState(() => resolveRouteComponent(path));
  return <Screen />;
};

export default RouteView;
