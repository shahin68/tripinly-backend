import { ROUTING_MODES } from '../routing.provider';
import { routeBody } from './valhalla.provider';

/** Town centres per Geofabrik region ([lat, lng]): what a new map is tested with and what the warm-up asks. */
export const VALHALLA_TOWNS: Readonly<Record<string, [number, number][]>> = {
  'europe/austria': [
    [48.2082, 16.3738],
    [47.8095, 13.055],
    [47.2692, 11.4041],
  ],
  'europe/belgium': [[50.8467, 4.3525]],
  'europe/bulgaria': [[42.6977, 23.3219]],
  'europe/croatia': [
    [45.8131, 15.9775],
    [43.5081, 16.4402],
  ],
  'europe/cyprus': [[35.1725, 33.365]],
  'europe/czech-republic': [[50.0875, 14.4213]],
  'europe/denmark': [[55.6761, 12.5683]],
  'europe/estonia': [[59.437, 24.7536]],
  'europe/finland': [[60.1699, 24.9384]],
  'europe/france': [
    [48.8566, 2.3522],
    [45.764, 4.8357],
    [43.7009, 7.2683],
  ],
  'europe/germany': [
    [52.52, 13.405],
    [48.1374, 11.5755],
    [53.5511, 9.9937],
    [50.9375, 6.9603],
  ],
  'europe/greece': [[37.9755, 23.7348]],
  'europe/great-britain': [
    [51.5074, -0.1278],
    [55.9533, -3.1883],
  ],
  'europe/hungary': [[47.4979, 19.0402]],
  'europe/iceland': [[64.1466, -21.9426]],
  'europe/ireland-and-northern-ireland': [[53.3498, -6.2603]],
  'europe/italy': [
    [41.9028, 12.4964],
    [45.4642, 9.19],
    [43.7696, 11.2558],
    [45.441, 12.321],
  ],
  'europe/latvia': [[56.9496, 24.1052]],
  'europe/lithuania': [[54.6872, 25.2797]],
  'europe/luxembourg': [[49.6116, 6.1319]],
  'europe/malta': [[35.8989, 14.5146]],
  'europe/netherlands': [[52.3676, 4.9041]],
  'europe/norway': [[59.9139, 10.7522]],
  'europe/poland': [
    [52.2297, 21.0122],
    [50.0614, 19.9383],
  ],
  'europe/portugal': [
    [38.7223, -9.1393],
    [41.1496, -8.611],
  ],
  'europe/romania': [[44.4268, 26.1025]],
  'europe/serbia': [[44.8125, 20.4612]],
  'europe/slovakia': [[48.1486, 17.1077]],
  'europe/slovenia': [[46.0569, 14.5058]],
  'europe/spain': [
    [40.4168, -3.7038],
    [41.3874, 2.1686],
    [37.3891, -5.9845],
  ],
  'europe/sweden': [[59.3293, 18.0686]],
  'europe/switzerland': [
    [47.3769, 8.5417],
    [46.2044, 6.1432],
  ],
};

/** A walk, a ride and a drive of about 2 km in each town these regions cover, asked like the api asks. */
export function townPaths(regions: readonly string[]): string[] {
  return Object.entries(VALHALLA_TOWNS)
    .filter(([country]) =>
      regions.some(
        (region) => country === region || country.startsWith(`${region}/`),
      ),
    )
    .flatMap(([, towns]) => towns)
    .flatMap(([lat, lng]) =>
      ROUTING_MODES.map((mode) => {
        const points = [
          { lat, lng },
          { lat: lat + 0.015, lng: lng + 0.015 },
        ];
        const json = JSON.stringify(routeBody(points, mode));
        return `/route?json=${encodeURIComponent(json)}`;
      }),
    );
}
