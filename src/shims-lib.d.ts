declare module "papaparse" {
  export type ParseMeta = {
    fields?: string[];
  };

  export type ParseResult<T> = {
    data: T[];
    meta: ParseMeta;
  };

  export type ParseError = {
    message: string;
  };

  export type ParseConfig<T> = {
    header?: boolean;
    skipEmptyLines?: boolean;
    complete?: (result: ParseResult<T>) => void;
    error?: (error: ParseError) => void;
  };

  const Papa: {
    parse<T>(input: File | string, config: ParseConfig<T>): void;
  };

  export default Papa;
}

declare module "leaflet" {
  const L: any;
  export default L;
}

declare module "react-leaflet" {
  import * as React from "react";

  export const MapContainer: React.ComponentType<any>;
  export const Marker: React.ComponentType<any>;
  export const Polyline: React.ComponentType<any>;
  export const TileLayer: React.ComponentType<any>;
  export const Tooltip: React.ComponentType<any>;
  export const CircleMarker: React.ComponentType<any>;
  export function useMap(): any;
}
