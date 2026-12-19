const React = require('react');
const { View } = require('react-native');

const MockVideo = React.forwardRef((props, ref) => {
  React.useImperativeHandle(ref, () => ({
    seek: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
  }));
  return React.createElement(View, { testID: 'mock-rn-video', ...props });
});

module.exports = MockVideo;
module.exports.default = MockVideo;
module.exports.Video = MockVideo;
