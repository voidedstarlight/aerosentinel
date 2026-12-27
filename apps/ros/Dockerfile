FROM ros:lyrical-ros-base AS build
WORKDIR /ws
# PX4 release/1.16. Generate only the four standalone interfaces used here.
ADD --checksum=sha256:2443e7bf980dcd8b529788a7851d6067c0c12f6bee8ccbf891e53284de5be6ab https://codeload.github.com/PX4/px4_msgs/tar.gz/392e831c1f659429ca83902e66820d7094591410 /tmp/messages.tar.gz
SHELL ["/bin/bash", "-c"]
RUN mkdir -p src/px4_msgs && \
    tar -xzf /tmp/messages.tar.gz -C src/px4_msgs --strip-components=1 --wildcards \
      '*/package.xml' '*/CMakeLists.txt' '*/msg/'{BatteryStatus,VehicleGlobalPosition,VehicleLandDetected,VehicleStatus}.msg && \
    source /opt/ros/lyrical/setup.bash && \
    colcon build --cmake-args -DBUILD_TESTING=OFF
COPY apps/ros/ src/aerosentinel_node/
RUN source install/setup.bash && colcon build --packages-select aerosentinel_node && \
    source install/setup.bash && python3 -c 'from px4_msgs.msg import BatteryStatus, VehicleGlobalPosition, VehicleLandDetected, VehicleStatus'

FROM ros:lyrical-ros-base
COPY --from=build /ws/install /ws/install
USER 1000:1000
ENV ROS_HOME=/tmp/ros
ENTRYPOINT ["bash", "-c", "source /ws/install/setup.bash && exec /ws/install/aerosentinel_node/lib/aerosentinel_node/monitor \"$@\"", "monitor"]
