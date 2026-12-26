export const report =
  "Full report text here... Vestibulum non nibh ultrices nulla tempus semper. Etiam vitae leo tristique, posuere ante sit amet, cursus orci. Quisque ornare, elit nec sodales commodo, mauris mi sodales augue, vitae convallis nibh tortor vel urna. Duis feugiat mi eu lobortis rhoncus. Sed sodales tempor arcu. Curabitur posuere venenatis lectus. Quisque aliquam fringilla maximus. Vivamus eget purus a ante lacinia posuere non sed ipsum. Nunc venenatis purus augue, egestas feugiat turpis volutpat eget. Cras at arcu orci.";
export const comment =
  "Comment text... Pellentesque at dapibus nisi, convallis facilisis urna. Pellentesque sagittis enim sed velit maximus aliquet. Mauris tincidunt cursus libero, quis gravida turpis. Proin condimentum eros et lectus lobortis, id molestie diam vehicula. In eu pellentesque nunc.";
// MapLibre uses longitude, latitude.
export const center: [number, number] = [-120.5381101, 46.5717719];
export const positions: Record<string, [number, number]> = {
  AC4: [-120.5411, 46.5716],
  AD3: [-120.5392, 46.5722],
  H1: [-120.5369, 46.5728],
  AD4: [-120.5365, 46.5708],
  H2: [-120.5354, 46.572],
  drone: [-120.5377, 46.5715],
  flight: [-120.5368, 46.5725],
};
export function makeSensor(id: string, area: string, index = -1) {
  const thermal =
    [0, 1, 3, 6, 7, 8, 9, 10].includes(index) || id === "F0"
      ? "Thermal 3.5"
      : "Thermal 3.1";
  return {
    id,
    name: id,
    area,
    mapped: !!positions[id] || index === -1,
    archived: false,
    sources: [3, 9].includes(index) ? thermal : "Vision 160/1.6, " + thermal,
    uptime: [3, 5, 10, 11, 12].includes(index) ? 23 : id === "AD4" ? 245 : 145,
    memory: [23, 12, 26, 70, 4, 15, 22, 25, 20, 19, 22, 6, 8, 24][index] ?? 18,
    version: index === 4 ? "1.0.22" : "1.0.24",
  };
}
export const sensors = [
  "AA0",
  "AA1",
  "AA2",
  "AA3",
  "AA4",
  "AA5",
  "AB0",
  "AB1",
  "AC0",
  "AC1",
  "AC2",
  "AC3",
  "AC4",
  "AD0",
  "AD1",
  "AD2",
  "AD3",
  "AD4",
  "F0",
  "F1",
  "G0",
  "G1",
  "H1",
  "H2",
].map((id, index) => {
  const area = id.startsWith("AD")
    ? "Administrative Building"
    : id.startsWith("F")
      ? "Back Field"
      : id === "H2"
        ? "Parking"
        : "Building " + (id.startsWith("A") ? id[1] : id[0]);
  return makeSensor(id, area, index);
});
export type Sensor = (typeof sensors)[number];
const recent = [
  ["AD3", "2026/12/01 19:36", "Motion detected, likely intrusion", "Critical"],
  [
    "AC4",
    "2026/12/01 19:32",
    "High thermal activity, likely intrusion",
    "Critical",
  ],
  ["AC0", "2026/11/24 22:10", "Motion detected, possible intrusion", "High"],
  ["AC1", "2026/06/02 03:49", "Motion detected, likely intrusion", "Critical"],
  ["AA4", "2026/06/02 03:45", "Motion detected, likely intrusion", "Critical"],
  [
    "F0",
    "2026/06/02 03:44",
    "High thermal activity, likely intrusion",
    "Critical",
  ],
  ["AB1", "2026/02/14 09:33", "Motion detected, possible debris", "Low"],
];
export const incidents = Array.from({ length: 86 }, (_, index) => {
  const id = 86 - index;
  const [sensor, date, title, priority] = recent[index] ?? [
    "AB1",
    "2026/02/14 09:33",
    "Mock data",
    id === 79 ? "Medium" : "Low",
  ];
  return {
    id,
    sensor,
    date,
    title,
    priority,
    open: index < 2,
    source: title.startsWith("High thermal") ? "Thermal 3.5" : "Vision 160/1.6",
    stage:
      index < 2
        ? "Report pending review"
        : [78, 74].includes(id)
          ? "Closed as false positive"
          : "Closed as resolved",
    artifacts: index < 58 ? 2 : 1,
    activity: [] as string[],
    comments: ["John Doe", "Thomas Doe"].map((name, i) => ({
      name,
      date: "2026/12/01 19:3" + (6 - i * 3),
      text: comment,
    })),
  };
});
export type Incident = (typeof incidents)[number];
