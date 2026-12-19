const React = require('react');
const { View } = require('react-native');

const MockMapView = React.forwardRef((props, ref) => {
  React.useImperativeHandle(ref, () => ({
    animateToRegion: jest.fn(),
    fitToCoordinates: jest.fn(),
  }));
  return React.createElement(
    View,
    { testID: 'mock-google-map-view', ...props },
    props.children,
  );
});

const MockMarker = props =>
  React.createElement(
    View,
    { testID: 'mock-google-map-marker', ...props },
    props.children,
  );

module.exports = MockMapView;
module.exports.default = MockMapView;
module.exports.Marker = MockMarker;
module.exports.PROVIDER_GOOGLE = 'google';
module.exports.PROVIDER_DEFAULT = null;
