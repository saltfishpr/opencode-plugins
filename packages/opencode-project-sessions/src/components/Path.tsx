export function PathText(props: { text: string }) {
  return (
    <span
      class="ps-description"
      dir="auto"
      onMouseEnter={(event) => {
        const element = event.currentTarget;
        if (element.scrollWidth > element.clientWidth) element.title = props.text;
      }}
      onMouseLeave={(event) => event.currentTarget.removeAttribute("title")}
    >
      {props.text}
    </span>
  );
}
